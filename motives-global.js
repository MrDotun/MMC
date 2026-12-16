/**
 * motives-global.js
 * Move-motive detector for GM-style annotation guidance.
 *
 * Identifies concrete reasons behind a move (pawn / knight / bishop / rook / queen)
 * so the AI receives accurate guidance instead of inventing shallow ideas.
 *
 * Designed for chess.js 0.10.3 (no board.attacks()).
 * Exposes: window.analyzeMoveMotives, window.formatMotivesForPrompt
 *
 * Usage (inside buildPromptForIndices):
 *   const motives = analyzeMoveMotives(gameBefore, moveVerbose, gameAfter, weSide);
 *   if (motives.summary) lineOutput += `\nMOTIVES: ${motives.summary}`;
 */

(function (global) {
    'use strict';

    const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    const PIECE_NAMES  = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

    const CENTRAL_SQUARES     = new Set(['d4','e4','d5','e5','c4','c5','f4','f5']);
    const GOOD_KNIGHT_SQUARES = new Set(['c3','f3','c6','f6','d4','e4','d5','e5','b5','g5','b4','g4']);
    const GOOD_BISHOP_SQUARES = new Set(['c4','f4','b5','g5','c5','f5','b4','g4','a3','h3','a6','h6']);
    const BACK_RANK           = { w: '1', b: '8' };

    // ─────────────────────────────────────────────────────────────
    // Public API
    // ─────────────────────────────────────────────────────────────

    /**
     * Main entry. Call with position BEFORE the move, the verbose move object,
     * and the position AFTER the move.
     *
     * @param {Chess} gameBefore  - chess.js instance before the move
     * @param {object} move       - verbose move {from,to,piece,color,san,captured?,flags?,promotion?}
     * @param {Chess} gameAfter   - chess.js instance after the move
     * @param {string} weSide     - 'White' or 'Black' (our repertoire side)
     * @returns {MotivesResult}
     */
    function analyzeMoveMotives(gameBefore, move, gameAfter, weSide) {
        if (!gameBefore || !move || !gameAfter) {
            return emptyResult();
        }

        const us   = move.color;                 // 'w' | 'b'
        const them = us === 'w' ? 'b' : 'w';
        const isOurMove = (weSide === 'White' && us === 'w') || (weSide === 'Black' && us === 'b');

        const result = emptyResult();
        result.piece     = move.piece;
        result.san       = move.san;
        result.color     = us;
        result.isOurMove = isOurMove;

        // ── Piece-specific reasons ──────────────────────────────
        switch (move.piece) {
            case 'p': collectPawnReasons(gameBefore, move, gameAfter, result); break;
            case 'n': collectKnightReasons(gameBefore, move, gameAfter, result); break;
            case 'b': collectBishopReasons(gameBefore, move, gameAfter, result); break;
            case 'r': collectRookReasons(gameBefore, move, gameAfter, result); break;
            case 'q': collectQueenReasons(gameBefore, move, gameAfter, result); break;
            case 'k': collectKingReasons(gameBefore, move, gameAfter, result); break;
        }

        // ── Shared tactical / positional tags ───────────────────
        addSharedTags(gameBefore, move, gameAfter, result);

        // ── Positional snapshot (after the move) ────────────────
        result.positional = evaluatePosition(gameAfter, us);

        // ── Human-readable summary for the AI prompt ────────────
        result.summary = buildSummary(result);

        return result;
    }

    /**
     * Compact one-line string ready for the AI prompt.
     * Example: "gains space; opens the c-file; develops with tempo on the bishop"
     */
    function formatMotivesForPrompt(motives) {
        if (!motives || !motives.summary) return '';
        return motives.summary;
    }

    // ─────────────────────────────────────────────────────────────
    // Pawn reasons
    // ─────────────────────────────────────────────────────────────

    function collectPawnReasons(before, move, after, out) {
        const reasons = out.reasons;

        // 1. Gain space
        if (isSpaceGainingPawn(before, move)) {
            reasons.push('gains space');
        }

        // 2. Open file(s) for our pieces
        const openedFiles = filesOpenedByPawnMove(before, move);
        if (openedFiles.length) {
            reasons.push('opens the ' + openedFiles.join(' and ') + ' file' + (openedFiles.length > 1 ? 's' : '') + ' for our pieces');
        }

        // 3. Open a diagonal
        const openedDiags = diagonalsOpenedByPawnMove(before, move);
        if (openedDiags.length) {
            reasons.push('opens the diagonal for our ' + openedDiags.join('/'));
        }

        // 4. Threaten to attack a piece (or prepare an attack)
        const attackThreat = pawnThreatensPiece(before, move, after);
        if (attackThreat) {
            reasons.push(attackThreat);
        }

        // 5. Pushing a passed pawn
        if (isPassedPawnPush(before, move, after)) {
            reasons.push('pushes a passed pawn');
        }

        // 6. Interposes / blocks a check or attack
        if (move.flags && move.flags.includes('c') === false) {
            // Check if the move blocked a discovered check or ray
            if (blocksCheckOrAttack(before, move, after)) {
                reasons.push('interposes / blocks the check or attack');
            }
        }

        // 7. Attacks a square (especially a key central or outpost square)
        const attackedSq = importantSquareAttackedByPawn(after, move);
        if (attackedSq) {
            reasons.push('attacks the ' + attackedSq + ' square');
        }

        // 8. Reinforces / solidifies a piece or square
        const reinforce = pawnReinforces(before, move, after);
        if (reinforce) {
            reasons.push(reinforce);
        }

        // Prophylaxis / preparing development (e2-e3, a3, h3, a6, h6…)
        if (isProphylacticPawn(before, move)) {
            reasons.push(prophylaxisLabel(move));
        }

        // Early e3/d3 preparing development
        if (isEarlyDevelopmentPrep(before, move)) {
            reasons.push('prepares development of the bishop / queen');
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Knight reasons
    // ─────────────────────────────────────────────────────────────

    function collectKnightReasons(before, move, after, out) {
        const reasons = out.reasons;

        // Development with tempo
        if (isDevelopment(before, move) && createsTempo(before, move, after)) {
            reasons.push('develops with tempo');
        } else if (isDevelopment(before, move)) {
            reasons.push('develops the knight');
        }

        // Threatens to win the bishop pair (NxB when we still have two bishops)
        if (threatensBishopPair(before, move, after)) {
            reasons.push('threatens to win the bishop pair');
        }

        // Threatens a fork
        const fork = threatensFork(before, move, after);
        if (fork) {
            reasons.push(fork);
        }

        // Attacks a piece / square
        const attack = pieceAttacksSomething(before, move, after);
        if (attack) {
            reasons.push(attack);
        }

        // Protects a piece
        const protect = protectsPiece(before, move, after);
        if (protect) {
            reasons.push(protect);
        }

        // Outpost / improvement
        if (GOOD_KNIGHT_SQUARES.has(move.to) && !isDevelopment(before, move)) {
            reasons.push('improves the knight toward a strong square');
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Bishop reasons
    // ─────────────────────────────────────────────────────────────

    function collectBishopReasons(before, move, after, out) {
        const reasons = out.reasons;

        // Puts pressure on a piece / pawn (not merely a square defended only by a pawn)
        const pressure = putsPressureOn(before, move, after);
        if (pressure) {
            reasons.push(pressure);
        }

        // Develops with tempo
        if (isDevelopment(before, move) && createsTempo(before, move, after)) {
            reasons.push('develops with tempo');
        } else if (isDevelopment(before, move)) {
            reasons.push('develops the bishop');
        }

        // Breaks a pin
        if (breaksPin(before, move, after)) {
            reasons.push('breaks the pin');
        }

        // Solidifies a piece or square
        const solid = protectsPiece(before, move, after);
        if (solid) {
            reasons.push(solid);
        }

        // Controls a long / important diagonal
        if (controlsLongDiagonal(after, move)) {
            reasons.push('controls the long diagonal');
        }

        // Threatens material (Bx…)
        if (move.captured) {
            reasons.push('wins material with ' + move.san);
        } else {
            const threatCap = threatensCapture(before, move, after);
            if (threatCap) reasons.push(threatCap);
        }

        // Clears a square / file / rank for another piece
        const clear = clearsPath(before, move, after);
        if (clear) {
            reasons.push(clear);
        }

        // Locks / traps / restricts a piece
        const restrict = restrictsEnemyPiece(before, move, after);
        if (restrict) {
            reasons.push(restrict);
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Rook reasons
    // ─────────────────────────────────────────────────────────────

    function collectRookReasons(before, move, after, out) {
        const reasons = out.reasons;

        // Occupies open or half-open file
        const fileType = fileOpenness(after, move.to[0], move.color);
        if (fileType === 'open') {
            reasons.push('occupies the open ' + move.to[0] + '-file');
        } else if (fileType === 'half-open') {
            reasons.push('occupies the half-open ' + move.to[0] + '-file');
        }

        // Attacks a piece
        const attack = pieceAttacksSomething(before, move, after);
        if (attack) {
            reasons.push(attack);
        }

        // Puts pressure on a weak pawn / piece
        const pressure = putsPressureOn(before, move, after);
        if (pressure) {
            reasons.push(pressure);
        }

        // Preparing a threat (doubling, lift, etc.)
        if (isRookLiftOrDouble(before, move, after)) {
            reasons.push('prepares a rook lift / doubling');
        }

        // Protects
        const protect = protectsPiece(before, move, after);
        if (protect) {
            reasons.push(protect);
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Queen reasons (combines rook + bishop ideas)
    // ─────────────────────────────────────────────────────────────

    function collectQueenReasons(before, move, after, out) {
        const reasons = out.reasons;

        // Pressure
        const pressure = putsPressureOn(before, move, after);
        if (pressure) {
            reasons.push(pressure);
        }

        // Attacks
        const attack = pieceAttacksSomething(before, move, after);
        if (attack) {
            reasons.push(attack);
        }

        // Development / centralisation
        if (isDevelopment(before, move)) {
            reasons.push('develops the queen');
        }

        // Threatens material
        if (move.captured) {
            reasons.push('wins material');
        } else {
            const threatCap = threatensCapture(before, move, after);
            if (threatCap) reasons.push(threatCap);
        }

        // Protects
        const protect = protectsPiece(before, move, after);
        if (protect) {
            reasons.push(protect);
        }

        // Queen trap / misplacement risk (deep in enemy territory, surrounded)
        if (isQueenDangerouslyPlaced(after, move)) {
            reasons.push('WARNING: the queen is deep in enemy territory and may become trapped or misplaced');
            out.warnings.push('queen may be trapped / misplaced');
        }

        // Open file occupation
        const fileType = fileOpenness(after, move.to[0], move.color);
        if (fileType === 'open') {
            reasons.push('takes the open ' + move.to[0] + '-file');
        }
    }

    // ─────────────────────────────────────────────────────────────
    // King reasons (castling mainly)
    // ─────────────────────────────────────────────────────────────

    function collectKingReasons(before, move, after, out) {
        if (move.flags && (move.flags.includes('k') || move.flags.includes('q'))) {
            out.reasons.push(move.flags.includes('k') ? 'castles kingside' : 'castles queenside');
            out.reasons.push('improves king safety and connects the rooks');
        } else if (isKingFleeing(before, move, after)) {
            out.reasons.push('moves the king out of danger');
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Shared tags (tempo, pin-break, check, capture, etc.)
    // ─────────────────────────────────────────────────────────────

    function addSharedTags(before, move, after, out) {
        // Check
        if (after.in_check()) {
            out.tags.push('check');
            if (!out.reasons.some(r => r.includes('check'))) {
                out.reasons.push('gives check');
            }
        }

        // Capture
        if (move.captured) {
            out.tags.push('capture');
            if (isSacrifice(move)) {
                out.tags.push('sacrifice');
                out.reasons.push('sacrifices material');
            }
        }

        // Castling already handled in king section
        if (move.promotion) {
            out.tags.push('promotion');
            out.reasons.push('promotes');
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Positional evaluation features (after the move)
    // ─────────────────────────────────────────────────────────────

    function evaluatePosition(game, us) {
        const them = us === 'w' ? 'b' : 'w';
        const board = game.board(); // 8x8 array of {type,color} or null

        let ourDev = 0, theirDev = 0;
        let ourBishops = 0, theirBishops = 0;
        let ourSpace = 0, theirSpace = 0;
        let ourCentralPawns = 0, theirCentralPawns = 0;
        let isolated = [], doubled = [];

        const files = 'abcdefgh';
        const pawnFiles = { w: {}, b: {} };

        for (let r = 0; r < 8; r++) {
            for (let f = 0; f < 8; f++) {
                const p = board[r][f];
                if (!p) continue;
                const sq = files[f] + (8 - r);
                const rank = 8 - r;

                // Development: non-pawn pieces that have left the back rank
                if (p.type !== 'p' && p.type !== 'k') {
                    const back = BACK_RANK[p.color];
                    if (String(rank) !== back) {
                        if (p.color === us) ourDev++;
                        else theirDev++;
                    }
                }

                // Bishop pair
                if (p.type === 'b') {
                    if (p.color === us) ourBishops++;
                    else theirBishops++;
                }

                // Space & centre (pawns on 4th/5th rank)
                if (p.type === 'p') {
                    const isAdvanced = (p.color === 'w' && rank >= 4) || (p.color === 'b' && rank <= 5);
                    if (isAdvanced) {
                        if (p.color === us) ourSpace++;
                        else theirSpace++;
                    }
                    if (CENTRAL_SQUARES.has(sq)) {
                        if (p.color === us) ourCentralPawns++;
                        else theirCentralPawns++;
                    }
                    // Track files for structure
                    const file = files[f];
                    if (!pawnFiles[p.color][file]) pawnFiles[p.color][file] = [];
                    pawnFiles[p.color][file].push(rank);
                }
            }
        }

        // Isolated / doubled for us
        for (const file of files) {
            const ranks = pawnFiles[us][file] || [];
            if (ranks.length >= 2) doubled.push(file);
            if (ranks.length === 1) {
                const left  = String.fromCharCode(file.charCodeAt(0) - 1);
                const right = String.fromCharCode(file.charCodeAt(0) + 1);
                const hasNeighbour = (pawnFiles[us][left] && pawnFiles[us][left].length) ||
                                     (pawnFiles[us][right] && pawnFiles[us][right].length);
                if (!hasNeighbour) isolated.push(file);
            }
        }

        // King safety (very rough: number of friendly pawns in front of king)
        const kingSq = findKing(game, us);
        let kingCover = 0;
        if (kingSq) {
            const kf = kingSq[0];
            const kr = parseInt(kingSq[1], 10);
            const dirs = us === 'w' ? [1, 2] : [-1, -2];
            for (const d of dirs) {
                for (const df of [-1, 0, 1]) {
                    const f = String.fromCharCode(kf.charCodeAt(0) + df);
                    const r = kr + d;
                    if (f >= 'a' && f <= 'h' && r >= 1 && r <= 8) {
                        const piece = game.get(f + r);
                        if (piece && piece.type === 'p' && piece.color === us) kingCover++;
                    }
                }
            }
        }

        return {
            betterDevelopment: ourDev > theirDev,
            ourDevelopment: ourDev,
            theirDevelopment: theirDev,
            hasBishopPair: ourBishops === 2 && theirBishops < 2,
            spaceAdvantage: ourSpace > theirSpace + 1,
            strongCentre: ourCentralPawns >= 2,
            isolatedPawns: isolated,
            doubledPawns: doubled,
            kingCoverPawns: kingCover,
            kingSafetyConcern: kingCover <= 1
        };
    }

    // ─────────────────────────────────────────────────────────────
    // Helper detectors
    // ─────────────────────────────────────────────────────────────

    function emptyResult() {
        return {
            piece: null, san: '', color: null, isOurMove: false,
            reasons: [], tags: [], warnings: [],
            positional: null, summary: ''
        };
    }

    function isDevelopment(before, move) {
        if (!['n', 'b', 'q', 'r'].includes(move.piece)) return false;
        const fromRank = move.from[1];
        const back = BACK_RANK[move.color];
        return fromRank === back;
    }

    function createsTempo(before, move, after) {
        // After the move, does the opponent have to address a threat
        // (check, hanging piece, or high-value capture)?
        if (after.in_check()) return true;

        // Does the moved piece now attack an unprotected or higher-value piece?
        const attacks = getCapturesAvailable(after, move.color);
        for (const cap of attacks) {
            if (cap.from !== move.to) continue; // only cares about the piece we just moved
            const targetVal = PIECE_VALUES[cap.captured] || 0;
            const ourVal    = PIECE_VALUES[move.piece] || 0;
            if (targetVal > ourVal) return true;          // attacks higher value
            if (!isDefendedByOpponent(after, cap.to, move.color)) return true; // hanging
        }
        return false;
    }

    function threatensBishopPair(before, move, after) {
        // Knight move that can capture a bishop next, and we still have two bishops
        if (move.piece !== 'n') return false;
        const ourBishops = countPiece(before, 'b', move.color);
        if (ourBishops < 2) return false;

        // After the move, can this knight capture a bishop?
        const captures = getCapturesAvailable(after, move.color);
        return captures.some(c => c.from === move.to && c.captured === 'b');
    }

    function threatensFork(before, move, after) {
        if (move.piece !== 'n' && move.piece !== 'q' && move.piece !== 'b') return null;
        // After the move, count valuable enemy pieces attacked by the moved piece
        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to && PIECE_VALUES[c.captured] >= 3);
        if (captures.length >= 2) {
            const names = captures.map(c => PIECE_NAMES[c.captured] || c.captured);
            return 'threatens a fork on ' + names.join(' and ');
        }
        // Also check + attack pattern
        if (after.in_check() && captures.length >= 1) {
            return 'threatens a fork (check + attack)';
        }
        return null;
    }

    function pieceAttacksSomething(before, move, after) {
        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to);
        if (!captures.length) return null;
        // Prefer highest value
        captures.sort((a, b) => (PIECE_VALUES[b.captured] || 0) - (PIECE_VALUES[a.captured] || 0));
        const best = captures[0];
        return 'attacks the ' + (PIECE_NAMES[best.captured] || best.captured) + ' on ' + best.to;
    }

    function putsPressureOn(before, move, after) {
        // Attack an enemy piece or pawn that is not solely defended by a pawn
        // (user preference: pressure is meaningful on pieces/pawns defended by pieces)
        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to);
        for (const cap of captures) {
            const target = after.get(cap.to);
            if (!target) continue;
            // Skip pure pawn-defended squares if the defender is only a pawn
            // (heuristic: if the cheapest recapture is a pawn and no other piece defends)
            if (isOnlyPawnDefended(after, cap.to, move.color === 'w' ? 'b' : 'w')) {
                // Still allow pressure on the pawn itself
                if (target.type === 'p') {
                    return 'puts pressure on the pawn on ' + cap.to;
                }
                continue;
            }
            return 'puts pressure on the ' + (PIECE_NAMES[target.type] || target.type) + ' on ' + cap.to;
        }
        return null;
    }

    function protectsPiece(before, move, after) {
        // Does the moved piece now defend one of our pieces that was under attack?
        // Approximate: look for our pieces that opponent could capture before,
        // and that are no longer capturable (or more heavily defended) after.
        // Lightweight version: if the move is not a capture and lands next to our hanging piece.
        const ourPieces = allOurPieces(after, move.color);
        for (const sq of ourPieces) {
            if (sq === move.to) continue;
            // Check if opponent can capture it
            const oppCaptures = getCapturesAvailable(after, move.color === 'w' ? 'b' : 'w')
                .filter(c => c.to === sq);
            if (oppCaptures.length === 0) continue;
            // Check whether our newly moved piece can recapture on that square
            const ourRecap = getCapturesAvailable(after, move.color)
                .some(c => c.from === move.to && c.to === sq);
            if (ourRecap) {
                const piece = after.get(sq);
                return 'protects the ' + (PIECE_NAMES[piece.type] || piece.type) + ' on ' + sq;
            }
        }
        return null;
    }

    function breaksPin(before, move, after) {
        // Classic case: knight on f3, queen on d1, enemy bishop on the diagonal → Be2 breaks the pin
        // Heuristic: a piece moved from a square that was between our king/queen and an enemy slider
        if (!['b', 'n', 'q', 'r'].includes(move.piece)) return false;

        // Check if before the move our king or queen was on the same ray as an enemy bishop/rook/queen
        // and the from-square was on that ray.
        const kingSq = findKing(before, move.color);
        const queenSq = findQueen(before, move.color);
        const targets = [kingSq, queenSq].filter(Boolean);

        for (const target of targets) {
            if (!target) continue;
            // See if from-square is between an enemy slider and the target
            const enemySliders = allEnemySliders(before, move.color);
            for (const slider of enemySliders) {
                if (isOnSameRay(slider.sq, target, move.from) && isBetween(slider.sq, target, move.from)) {
                    // After the move the piece is no longer on that ray → pin broken
                    if (!isOnSameRay(slider.sq, target, move.to)) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    function controlsLongDiagonal(after, move) {
        if (move.piece !== 'b' && move.piece !== 'q') return false;
        const file = move.to.charCodeAt(0) - 97;
        const rank = parseInt(move.to[1], 10) - 1;
        // a1-h8 or h1-a8
        return (file === rank) || (file + rank === 7);
    }

    function threatensCapture(before, move, after) {
        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to && PIECE_VALUES[c.captured] >= 3);
        if (!captures.length) return null;
        captures.sort((a, b) => (PIECE_VALUES[b.captured] || 0) - (PIECE_VALUES[a.captured] || 0));
        const best = captures[0];
        return 'threatens to win the ' + (PIECE_NAMES[best.captured] || best.captured) + ' on ' + best.to;
    }

    function clearsPath(before, move, after) {
        // Did moving this piece open a line for a rook / queen / bishop behind it?
        // Simple heuristic: if a friendly rook/queen is on the same file/rank/diagonal
        // and the from-square was between them and an open direction.
        const friendly = allOurPieces(before, move.color)
            .map(sq => ({ sq, p: before.get(sq) }))
            .filter(x => x.p && (x.p.type === 'r' || x.p.type === 'q' || x.p.type === 'b'));

        for (const f of friendly) {
            if (f.sq === move.from) continue;
            if (isOnSameRay(f.sq, move.from, move.from) && isBetween(f.sq, someFarSquare(f.sq, move.from), move.from)) {
                return 'clears the path for the ' + (PIECE_NAMES[f.p.type] || f.p.type);
            }
        }
        return null;
    }

    function restrictsEnemyPiece(before, move, after) {
        // After the move, does an enemy piece have significantly fewer legal moves?
        // Too expensive to compute fully; skip heavy version.
        return null;
    }

    function isQueenDangerouslyPlaced(after, move) {
        if (move.piece !== 'q') return false;
        const rank = parseInt(move.to[1], 10);
        const isDeep = (move.color === 'w' && rank >= 6) || (move.color === 'b' && rank <= 3);
        if (!isDeep) return false;

        // Count enemy pieces attacking the queen's square or adjacent
        const opp = move.color === 'w' ? 'b' : 'w';
        const attackers = getCapturesAvailable(after, opp).filter(c => c.to === move.to);
        // Also count nearby enemy pieces
        let nearby = 0;
        const files = 'abcdefgh';
        const fIdx = move.to.charCodeAt(0) - 97;
        const r = rank;
        for (let df = -2; df <= 2; df++) {
            for (let dr = -2; dr <= 2; dr++) {
                if (df === 0 && dr === 0) continue;
                const nf = files[fIdx + df];
                const nr = r + dr;
                if (!nf || nr < 1 || nr > 8) continue;
                const p = after.get(nf + nr);
                if (p && p.color === opp) nearby++;
            }
        }
        return attackers.length >= 1 && nearby >= 3;
    }

    function isSpaceGainingPawn(before, move) {
        if (move.piece !== 'p') return false;
        const fromRank = parseInt(move.from[1], 10);
        const toRank   = parseInt(move.to[1], 10);
        const advance  = move.color === 'w' ? (toRank - fromRank) : (fromRank - toRank);
        // Typical space: d4, e4, c4, f4, b4, g4, a4, h4 and further
        if (advance < 1) return false;
        if (CENTRAL_SQUARES.has(move.to)) return true;
        // Side-space: b4/b5, g4/g5, a4/a5, h4/h5
        const sideFiles = new Set(['a','b','g','h']);
        if (sideFiles.has(move.to[0]) && ((move.color === 'w' && toRank >= 4) || (move.color === 'b' && toRank <= 5))) {
            return true;
        }
        return false;
    }

    function filesOpenedByPawnMove(before, move) {
        // A pawn move can open the file it leaves (if no other pawn remains)
        const file = move.from[0];
        const stillHasPawn = hasFriendlyPawnOnFile(before, file, move.color, move.from);
        if (!stillHasPawn) return [file];
        return [];
    }

    function diagonalsOpenedByPawnMove(before, move) {
        // Very approximate: if the pawn left a diagonal that a friendly bishop sits on
        const opened = [];
        const ourBishops = allOurPieces(before, move.color)
            .filter(sq => {
                const p = before.get(sq);
                return p && p.type === 'b';
            });
        for (const bsq of ourBishops) {
            if (isOnSameDiagonal(bsq, move.from) && isBetween(bsq, someFarSquare(bsq, move.from), move.from)) {
                opened.push('bishop');
                break;
            }
        }
        return opened;
    }

    function pawnThreatensPiece(before, move, after) {
        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to && c.piece === 'p');
        if (!captures.length) return null;
        const best = captures.sort((a, b) => (PIECE_VALUES[b.captured] || 0) - (PIECE_VALUES[a.captured] || 0))[0];
        return 'threatens the ' + (PIECE_NAMES[best.captured] || best.captured) + ' on ' + best.to;
    }

    function isPassedPawnPush(before, move, after) {
        if (move.piece !== 'p') return false;
        // No enemy pawns on the same or adjacent files ahead of this pawn
        const file = move.to[0];
        const rank = parseInt(move.to[1], 10);
        const opp  = move.color === 'w' ? 'b' : 'w';
        const files = [file];
        if (file > 'a') files.push(String.fromCharCode(file.charCodeAt(0) - 1));
        if (file < 'h') files.push(String.fromCharCode(file.charCodeAt(0) + 1));

        for (const f of files) {
            for (let r = 1; r <= 8; r++) {
                if (move.color === 'w' && r <= rank) continue;
                if (move.color === 'b' && r >= rank) continue;
                const p = after.get(f + r);
                if (p && p.type === 'p' && p.color === opp) return false;
            }
        }
        return true;
    }

    function blocksCheckOrAttack(before, move, after) {
        // If we were in check before and not after, the move blocked or captured the checker
        if (before.in_check() && !after.in_check()) return true;
        return false;
    }

    function importantSquareAttackedByPawn(after, move) {
        if (move.piece !== 'p') return null;
        // Does the pawn now attack a central square or an outpost?
        const attacks = pawnAttackSquares(move.to, move.color);
        for (const sq of attacks) {
            if (CENTRAL_SQUARES.has(sq)) return sq;
        }
        return null;
    }

    function pawnReinforces(before, move, after) {
        // Defends one of our pieces
        const protect = protectsPiece(before, move, after);
        if (protect) return protect.replace('protects', 'reinforces');
        return null;
    }

    function isProphylacticPawn(before, move) {
        // a3, h3, a6, h6, g3, b3 etc. early or to stop pins / Nh5 ideas
        const san = move.san.replace(/[+#]/g, '');
        const prophylaxis = new Set(['a3','h3','a6','h6','g3','b3','g6','b6']);
        return prophylaxis.has(san);
    }

    function prophylaxisLabel(move) {
        const san = move.san.replace(/[+#]/g, '');
        if (san === 'h3' || san === 'a3' || san === 'h6' || san === 'a6') {
            return 'prophylaxis — prevents a pin / stops Nh5-xf4 ideas and keeps the bishop pair options';
        }
        return 'prophylactic pawn move';
    }

    function isEarlyDevelopmentPrep(before, move) {
        // e3 / d3 in the opening (few pieces developed)
        const san = move.san.replace(/[+#]/g, '');
        if (san !== 'e3' && san !== 'd3' && san !== 'e6' && san !== 'd6') return false;
        const historyLen = before.history().length;
        return historyLen < 12;
    }

    function fileOpenness(game, file, color) {
        let ourPawns = 0, theirPawns = 0;
        const opp = color === 'w' ? 'b' : 'w';
        for (let r = 1; r <= 8; r++) {
            const p = game.get(file + r);
            if (p && p.type === 'p') {
                if (p.color === color) ourPawns++;
                else theirPawns++;
            }
        }
        if (ourPawns === 0 && theirPawns === 0) return 'open';
        if (ourPawns === 0 && theirPawns > 0) return 'half-open';
        return 'closed';
    }

    function isRookLiftOrDouble(before, move, after) {
        // Rook moves to the 3rd/4th rank (lift) or onto a file already occupied by our rook
        if (move.piece !== 'r') return false;
        const rank = parseInt(move.to[1], 10);
        if ((move.color === 'w' && (rank === 3 || rank === 4)) ||
            (move.color === 'b' && (rank === 6 || rank === 5))) {
            return true;
        }
        // Doubling: another of our rooks already on this file
        const file = move.to[0];
        for (let r = 1; r <= 8; r++) {
            const sq = file + r;
            if (sq === move.to) continue;
            const p = after.get(sq);
            if (p && p.type === 'r' && p.color === move.color) return true;
        }
        return false;
    }

    function isKingFleeing(before, move, after) {
        return before.in_check() && !after.in_check();
    }

    function isSacrifice(move) {
        if (!move.captured) return false;
        return (PIECE_VALUES[move.piece] || 0) > (PIECE_VALUES[move.captured] || 0);
    }

    // ─────────────────────────────────────────────────────────────
    // Low-level board helpers (chess.js 0.10.3 compatible)
    // ─────────────────────────────────────────────────────────────

    function getCapturesAvailable(game, color) {
        // Temporarily ensure it is that side's turn
        const fen = game.fen();
        const parts = fen.split(' ');
        const stm = parts[1];
        let temp = game;
        let created = false;
        if (stm !== color) {
            // Flip side to move
            parts[1] = color;
            // Clear en-passant for safety
            parts[3] = '-';
            temp = new Chess(parts.join(' '));
            created = true;
        }
        const moves = temp.moves({ verbose: true }).filter(m => m.captured);
        return moves;
    }

    function isDefendedByOpponent(game, sq, ourColor) {
        const opp = ourColor === 'w' ? 'b' : 'w';
        const caps = getCapturesAvailable(game, opp);
        return caps.some(c => c.to === sq);
    }

    function isOnlyPawnDefended(game, sq, defenderColor) {
        const caps = getCapturesAvailable(game, defenderColor)
            .filter(c => c.to === sq);
        if (!caps.length) return false;
        return caps.every(c => c.piece === 'p');
    }

    function allOurPieces(game, color) {
        const sqs = [];
        const files = 'abcdefgh';
        for (let f = 0; f < 8; f++) {
            for (let r = 1; r <= 8; r++) {
                const sq = files[f] + r;
                const p = game.get(sq);
                if (p && p.color === color) sqs.push(sq);
            }
        }
        return sqs;
    }

    function allEnemySliders(game, ourColor) {
        const opp = ourColor === 'w' ? 'b' : 'w';
        const out = [];
        const files = 'abcdefgh';
        for (let f = 0; f < 8; f++) {
            for (let r = 1; r <= 8; r++) {
                const sq = files[f] + r;
                const p = game.get(sq);
                if (p && p.color === opp && (p.type === 'b' || p.type === 'r' || p.type === 'q')) {
                    out.push({ sq, type: p.type });
                }
            }
        }
        return out;
    }

    function findKing(game, color) {
        const files = 'abcdefgh';
        for (let f = 0; f < 8; f++) {
            for (let r = 1; r <= 8; r++) {
                const sq = files[f] + r;
                const p = game.get(sq);
                if (p && p.type === 'k' && p.color === color) return sq;
            }
        }
        return null;
    }

    function findQueen(game, color) {
        const files = 'abcdefgh';
        for (let f = 0; f < 8; f++) {
            for (let r = 1; r <= 8; r++) {
                const sq = files[f] + r;
                const p = game.get(sq);
                if (p && p.type === 'q' && p.color === color) return sq;
            }
        }
        return null;
    }

    function countPiece(game, type, color) {
        let n = 0;
        const files = 'abcdefgh';
        for (let f = 0; f < 8; f++) {
            for (let r = 1; r <= 8; r++) {
                const p = game.get(files[f] + r);
                if (p && p.type === type && p.color === color) n++;
            }
        }
        return n;
    }

    function hasFriendlyPawnOnFile(game, file, color, excludeSq) {
        for (let r = 1; r <= 8; r++) {
            const sq = file + r;
            if (sq === excludeSq) continue;
            const p = game.get(sq);
            if (p && p.type === 'p' && p.color === color) return true;
        }
        return false;
    }

    function pawnAttackSquares(sq, color) {
        const file = sq[0];
        const rank = parseInt(sq[1], 10);
        const dir  = color === 'w' ? 1 : -1;
        const out  = [];
        for (const df of [-1, 1]) {
            const f = String.fromCharCode(file.charCodeAt(0) + df);
            const r = rank + dir;
            if (f >= 'a' && f <= 'h' && r >= 1 && r <= 8) out.push(f + r);
        }
        return out;
    }

    function isOnSameRay(a, b, c) {
        // a, b, c are squares; returns true if they share file, rank or diagonal
        return isOnSameFile(a, b) || isOnSameRank(a, b) || isOnSameDiagonal(a, b);
    }

    function isOnSameFile(a, b) { return a[0] === b[0]; }
    function isOnSameRank(a, b) { return a[1] === b[1]; }
    function isOnSameDiagonal(a, b) {
        const af = a.charCodeAt(0) - 97, ar = parseInt(a[1], 10);
        const bf = b.charCodeAt(0) - 97, br = parseInt(b[1], 10);
        return Math.abs(af - bf) === Math.abs(ar - br);
    }

    function isBetween(a, b, mid) {
        // Is mid strictly between a and b on a ray?
        if (!isOnSameRay(a, b, mid)) return false;
        const coords = s => [s.charCodeAt(0) - 97, parseInt(s[1], 10)];
        const [ax, ay] = coords(a);
        const [bx, by] = coords(b);
        const [mx, my] = coords(mid);
        const minX = Math.min(ax, bx), maxX = Math.max(ax, bx);
        const minY = Math.min(ay, by), maxY = Math.max(ay, by);
        return mx >= minX && mx <= maxX && my >= minY && my <= maxY &&
               !(mx === ax && my === ay) && !(mx === bx && my === by);
    }

    function someFarSquare(from, through) {
        // Return a square further along the same direction (used only for ray tests)
        const coords = s => [s.charCodeAt(0) - 97, parseInt(s[1], 10)];
        const [fx, fy] = coords(from);
        const [tx, ty] = coords(through);
        const dx = Math.sign(tx - fx) || 0;
        const dy = Math.sign(ty - fy) || 0;
        let x = tx, y = ty;
        for (let i = 0; i < 7; i++) {
            x += dx; y += dy;
            if (x < 0 || x > 7 || y < 1 || y > 8) break;
        }
        return String.fromCharCode(97 + Math.max(0, Math.min(7, x))) + Math.max(1, Math.min(8, y));
    }

    // ─────────────────────────────────────────────────────────────
    // Summary builder (human tone for the AI)
    // ─────────────────────────────────────────────────────────────

    function buildSummary(result) {
        const parts = [];

        // Primary reasons first
        if (result.reasons.length) {
            // Deduplicate while preserving order
            const seen = new Set();
            for (const r of result.reasons) {
                const key = r.toLowerCase();
                if (!seen.has(key)) {
                    seen.add(key);
                    parts.push(r);
                }
            }
        }

        // Important positional notes (only the striking ones)
        if (result.positional) {
            const pos = result.positional;
            if (pos.hasBishopPair) parts.push('we have the bishop pair');
            if (pos.betterDevelopment) parts.push('we are ahead in development');
            if (pos.spaceAdvantage) parts.push('we have a space advantage');
            if (pos.strongCentre) parts.push('we control the centre');
            if (pos.isolatedPawns.length) parts.push('isolated pawn(s) on ' + pos.isolatedPawns.join(','));
            if (pos.doubledPawns.length) parts.push('doubled pawns on ' + pos.doubledPawns.join(','));
            if (pos.kingSafetyConcern) parts.push('king cover is thin');
        }

        // Warnings
        if (result.warnings.length) {
            parts.push(...result.warnings);
        }

        return parts.slice(0, 6).join('; '); // keep it compact
    }

    // ─────────────────────────────────────────────────────────────
    // Export
    // ─────────────────────────────────────────────────────────────

    global.analyzeMoveMotives   = analyzeMoveMotives;
    global.formatMotivesForPrompt = formatMotivesForPrompt;

})(typeof window !== 'undefined' ? window : globalThis);
