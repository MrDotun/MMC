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

        // Pawn captures / exchanges: never "gains space" — prefer open files / release tension
        const isPawnCapture = !!(move.captured);

        // 1. Gain space (only non-capturing advances that cross into enemy half / 4th-5th)
        // User: no space claim if the pawn can be captured next move.
        if (!isPawnCapture && isSpaceGainingPawn(before, move) && !isEnPrise(after, move)) {
            const san = (move.san || '').replace(/[+#]/g, '');
            if (san === 'd4' || san === 'd5' || san === 'e4' || san === 'e5' || san === 'c4' || san === 'c5') {
                reasons.push('controls the centre with a pawn');
            } else {
                reasons.push('gains space');
            }
        }

        if (isPawnCapture) {
            reasons.push('releases the tension / exchanges pawns');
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

        // 4. Pressure on a piece (never "attacks a square")
        const attackThreat = pawnThreatensPiece(before, move, after);
        if (attackThreat) {
            reasons.push(attackThreat);
        }

        // 5. Pushing a passed pawn — only claim it if the pawn is reasonably healthy
        const passedInfo = classifyPassedPawn(before, move, after);
        if (passedInfo.passed) {
            if (passedInfo.healthy) {
                reasons.push('pushes a dangerous passed pawn');
            } else {
                // Passed but weak / isolated / unsupported — still note it, but honestly
                reasons.push('creates a passed pawn (though it is currently unsupported / vulnerable)');
            }
        }

        // 6. Interposes / blocks a check or attack
        if (move.flags && move.flags.includes('c') === false) {
            // Check if the move blocked a discovered check or ray
            if (blocksCheckOrAttack(before, move, after)) {
                reasons.push('interposes / blocks the check or attack');
            }
        }

        // 7. Do NOT claim "attacks a square" — squares are not attacked in commentary.
        //    Early e6/d6/e3/d3 only prepare development or a later central break.

        // 8. Reinforces / solidifies a piece or square
        const reinforce = pawnReinforces(before, move, after);
        if (reinforce) {
            reasons.push(reinforce);
        }
        const centralGuard = pawnReinforcesCentral(before, move, after);
        if (centralGuard) {
            reasons.push(centralGuard);
        }

        // Fianchetto preparation: g3/g6/b3/b6 while the nearby bishop is still home
        const fianchetto = fianchettoPrepLabel(before, move);
        if (fianchetto) {
            reasons.push(fianchetto);
        } else if (isProphylacticPawn(before, move)) {
            reasons.push(prophylaxisLabel(move));
        }

        // Early e3/d3/e6/d6: prepare bishop development and/or a break — not when the break is already played
        if (isEarlyDevelopmentPrep(before, move)) {
            const san = move.san.replace(/[+#]/g, '');
            if (san === 'e6' || san === 'e3') {
                reasons.push('prepares development of the bishop and supports a later d5/d4 break');
            } else if (san === 'd6' || san === 'd3') {
                reasons.push('prepares development of the bishop and supports a later e5/e4 break');
            } else {
                reasons.push('prepares development of the bishop / queen');
            }
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Knight reasons
    // ─────────────────────────────────────────────────────────────

    function collectKnightReasons(before, move, after, out) {
        const reasons = out.reasons;

        // Capture: exchange if the knight can be taken back
        if (move.captured) {
            if (isEnPrise(after, move)) {
                reasons.push('exchanges material');
            } else {
                reasons.push('wins material');
            }
        }

        // Development with tempo (strict)
        if (isDevelopment(before, move) && createsTempo(before, move, after)) {
            reasons.push('develops with tempo');
        } else if (isDevelopment(before, move)) {
            reasons.push('develops the knight');
        }

        // Threatens the bishop pair
        if (threatensBishopPair(before, move, after)) {
            reasons.push('threatens the bishop pair');
        }

        // Real fork only
        const fork = threatensFork(before, move, after);
        if (fork) {
            reasons.push(fork);
        }

        // Attack / pressure (strict — no attack on pawn-defended units)
        const attack = pieceAttacksSomething(before, move, after);
        if (attack) reasons.push(attack);
        const pressure = putsPressureOn(before, move, after);
        if (pressure) reasons.push(pressure);

        const protect = protectsPiece(before, move, after);
        if (protect) reasons.push(protect);

        // Strong central knight: d4/e4/d5/e5 and not en prise
        const centralKnight = new Set(['d4', 'e4', 'd5', 'e5']);
        if (centralKnight.has(move.to) && !isEnPrise(after, move)) {
            reasons.push('centralises the knight on a strong square');
        } else if (GOOD_KNIGHT_SQUARES.has(move.to) && !isDevelopment(before, move) && !isEnPrise(after, move)) {
            reasons.push('improves the knight toward a strong square');
        }
    }

    // ─────────────────────────────────────────────────────────────
    // Bishop reasons
    // ─────────────────────────────────────────────────────────────

    function collectBishopReasons(before, move, after, out) {
        const reasons = out.reasons;

        // Blocking a check is the PRIMARY motive — do not reframe as tempo on the checker
        const blockedCheck = before.in_check() && !after.in_check();
        if (blockedCheck) {
            reasons.push('blocks the check / defends against the check');
            // Still allow development note if the bishop left the back rank
            if (isDevelopment(before, move)) {
                reasons.push('develops the bishop while answering the check');
            }
            // Optional secondary: the interposing piece may later trade, but not "tempo"
            return; // stop here — defense was the real point
        }

        // Pin is more precise than generic tempo when applicable
        const pin = createsPin(before, move, after);
        if (pin) {
            reasons.push(pin);
        }

        // Puts pressure (strict rules)
        const pressure = putsPressureOn(before, move, after);
        if (pressure) {
            reasons.push(pressure);
        }

        // Develops with tempo only under strict rule (attacks R/Q while protected)
        if (isDevelopment(before, move) && createsTempo(before, move, after)) {
            reasons.push('develops with tempo');
        } else if (isDevelopment(before, move)) {
            reasons.push('develops the bishop');
        }

        if (preparesCastling(before, move)) {
            reasons.push('prepares castling');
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

        // Controls a long / important diagonal (5+ squares)
        if (controlsLongDiagonal(after, move)) {
            reasons.push('controls the long diagonal');
        }

        const noCastle = preventsCastling(before, move, after);
        if (noCastle) {
            reasons.push(noCastle);
        }

        // Capture: exchange if recapturable, otherwise wins material
        if (move.captured) {
            if (isEnPrise(after, move)) {
                reasons.push('exchanges / releases the tension with ' + move.san);
            } else {
                reasons.push('wins material with ' + move.san);
            }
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

        // Retreat: queen was under attack on the from-square (e.g. Nc6 hitting Qd4 → Qd2)
        const opp = move.color === 'w' ? 'b' : 'w';
        const wasAttacked = attackersOfSquare(before, move.from, opp).length > 0;
        const stillAttacked = attackersOfSquare(after, move.to, opp).length > 0;
        if (wasAttacked && !stillAttacked) {
            reasons.push('retreats the queen to safety from the attack');
            // May still keep pressure along a file/diagonal — note lightly
            const fileSame = move.from[0] === move.to[0];
            if (fileSame) {
                reasons.push('keeps pressure along the ' + move.to[0] + '-file');
            }
            // Do not pile on weak "attacks unprotected pawn" noise for a clear retreat
            const protect = protectsPiece(before, move, after);
            if (protect) reasons.push(protect);
            return;
        }

        // Protecting a friendly piece is often the real idea (e.g. Qf5 protecting Nh5)
        const protect = protectsPiece(before, move, after);
        if (protect) {
            reasons.push(protect);
        }

        // Pressure / attacks only under strict rules
        const pressure = putsPressureOn(before, move, after);
        if (pressure) {
            reasons.push(pressure);
        }
        const attack = pieceAttacksSomething(before, move, after);
        if (attack) {
            reasons.push(attack);
        }

        // Development / centralisation
        if (isDevelopment(before, move)) {
            reasons.push('develops the queen');
        }

        // Capture: exchange if recapturable
        if (move.captured) {
            if (isEnPrise(after, move)) {
                reasons.push('exchanges material');
            } else {
                reasons.push('wins material');
            }
        } else {
            const threatCap = threatensCapture(before, move, after);
            if (threatCap) reasons.push(threatCap);
        }

        // Our queen may be trapped — only if truly deep and not a simple recapture exchange
        if (!move.captured && isQueenDangerouslyPlaced(after, move)) {
            reasons.push('WARNING: our queen is deep / restricted and may become trapped');
            out.warnings.push('our queen may be trapped / misplaced');
        }

        // Enemy queen trapped or restricted in a corner
        const trapEnemy = detectsEnemyQueenTrap(after, move);
        if (trapEnemy) {
            reasons.push(trapEnemy);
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
            out.reasons.push('improves king safety');
            // Connects rooks only if the back rank between them is empty
            if (rooksConnected(after, move.color)) {
                out.reasons.push('connects the rooks');
            }
        } else if (isKingFleeing(before, move, after)) {
            out.reasons.push('moves the king out of danger');
        } else {
            // Quiet king improve (e.g. Kg7 in endgame without queens)
            const hasQueens = countPiece(after, 'q', 'w') + countPiece(after, 'q', 'b') > 0;
            if (!hasQueens) {
                out.reasons.push('improves the king position (no queens — king can approach the centre)');
            }
        }
    }

    function rooksConnected(game, color) {
        const back = BACK_RANK[color];
        const rooks = [];
        const files = 'abcdefgh';
        for (let f = 0; f < 8; f++) {
            const sq = files[f] + back;
            const p = game.get(sq);
            if (p && p.type === 'r' && p.color === color) rooks.push(f);
        }
        if (rooks.length < 2) return false;
        const a = Math.min(rooks[0], rooks[1]);
        const b = Math.max(rooks[0], rooks[1]);
        for (let f = a + 1; f < b; f++) {
            if (game.get(files[f] + back)) return false;
        }
        return true;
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

        // Isolated / doubled for us + nuance flags
        const doubledUseful = []; // doubled but they restrict / control key squares
        const doubledWeak   = []; // classic weak doubled pawns
        for (const file of files) {
            const ranks = pawnFiles[us][file] || [];
            if (ranks.length >= 2) {
                doubled.push(file);
                // Heuristic: doubled pawns that sit on / control central or outpost squares
                // are often useful (restrict knights, control d4/d5/e4/e5). Otherwise weak.
                let useful = false;
                for (const rk of ranks) {
                    const sq = file + rk;
                    if (CENTRAL_SQUARES.has(sq)) useful = true;
                    // Also useful if they attack a good knight outpost
                    const atks = pawnAttackSquares(sq, us);
                    for (const a of atks) {
                        if (GOOD_KNIGHT_SQUARES.has(a) || CENTRAL_SQUARES.has(a)) useful = true;
                    }
                }
                if (useful) doubledUseful.push(file);
                else doubledWeak.push(file);
            }
            if (ranks.length === 1) {
                const left  = String.fromCharCode(file.charCodeAt(0) - 1);
                const right = String.fromCharCode(file.charCodeAt(0) + 1);
                const hasNeighbour = (pawnFiles[us][left] && pawnFiles[us][left].length) ||
                                     (pawnFiles[us][right] && pawnFiles[us][right].length);
                if (!hasNeighbour) isolated.push(file);
            }
        }

        // King safety — only flag concern when the opponent can realistically attack
        const kingSq = findKing(game, us);
        let kingCover = 0;
        let opponentCanAttackKing = false;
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

            // Can the opponent actually get to the king?
            // 1. Open or half-open file toward the king with an enemy heavy piece
            // 2. Enemy queen/rook/bishop already on a ray that can check
            // 3. Many pieces still on the board (attacking potential exists)
            const totalPieces = ourDev + theirDev + 2; // rough
            const enemyHeavyNear = getCapturesAvailable(game, them).some(c => {
                // enemy piece that can move onto the king's file/rank/diagonal
                return c.to[0] === kf || c.to[1] === String(kr);
            });
            // Simple open-file check on king's file
            let ourPawnsOnKingFile = 0, theirPawnsOnKingFile = 0;
            for (let r = 1; r <= 8; r++) {
                const p = game.get(kf + r);
                if (p && p.type === 'p') {
                    if (p.color === us) ourPawnsOnKingFile++;
                    else theirPawnsOnKingFile++;
                }
            }
            const kingFileOpen = ourPawnsOnKingFile === 0;
            // Only claim real danger if cover is thin AND (file is open or enemy has attacking pieces nearby)
            opponentCanAttackKing = (kingCover <= 1) && (kingFileOpen || enemyHeavyNear || totalPieces >= 10);
        }

        // Pawn majorities: ONLY queenside (a–c). Never report kingside majority.
        function countWing(color, filesList) {
            let n = 0;
            for (const f of filesList) {
                n += (pawnFiles[color][f] || []).length;
            }
            return n;
        }
        const qsFiles = ['a','b','c'];
        const ourQS = countWing(us, qsFiles), theirQS = countWing(them, qsFiles);
        let majority = null;
        if (ourQS >= 3 && ourQS > theirQS) majority = 'queenside (' + ourQS + ' vs ' + theirQS + ')';
        let oppMajority = null;
        if (theirQS >= 3 && theirQS > ourQS) oppMajority = 'queenside (' + theirQS + ' vs ' + ourQS + ')';

        // Development lead: more pieces off the back rank, BUT
        // if they have castled and we have not, do not claim we are ahead
        // solely from piece counts (user rule).
        const ourKing = findKing(game, us);
        const theirKing = findKing(game, them);
        const ourBack = BACK_RANK[us];
        const theirBack = BACK_RANK[them];
        const weCastled = ourKing && ourKing[1] !== ourBack; // king left e-file rank → likely castled or moved
        // More precise: king not on e1/e8 and rook not on original corner is rough;
        // simple rule: if king is on g/c file of back rank, treat as castled.
        const weHaveCastled = ourKing && (
            (us === 'w' && (ourKing === 'g1' || ourKing === 'c1')) ||
            (us === 'b' && (ourKing === 'g8' || ourKing === 'c8'))
        );
        const theyHaveCastled = theirKing && (
            (them === 'w' && (theirKing === 'g1' || theirKing === 'c1')) ||
            (them === 'b' && (theirKing === 'g8' || theirKing === 'c8'))
        );

        let betterDev = ourDev > theirDev;
        // Exception: they castled, we have not → do not claim development lead
        if (theyHaveCastled && !weHaveCastled) {
            betterDev = false;
        }

        return {
            betterDevelopment: betterDev,
            ourDevelopment: ourDev,
            theirDevelopment: theirDev,
            hasBishopPair: ourBishops === 2 && theirBishops < 2,
            spaceAdvantage: ourSpace > theirSpace + 1,
            strongCentre: ourCentralPawns >= 2,
            isolatedPawns: isolated,
            doubledPawns: doubled,
            doubledUseful: doubledUseful,
            doubledWeak: doubledWeak,
            kingCoverPawns: kingCover,
            kingSafetyConcern: opponentCanAttackKing,
            pawnMajority: majority,
            opponentMajority: oppMajority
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
        // User rule: develop with tempo only when the new piece attacks a GREATER
        // piece (rook, queen, or king) AND our developing piece is itself protected.
        // Attacking a knight/bishop with a bishop is pressure, not tempo.
        if (before.in_check() && !after.in_check()) return false;
        if (after.in_check()) return true; // check is always a tempo

        const opp = move.color === 'w' ? 'b' : 'w';
        const ourDef = countDefenders(after, move.to, move.color);
        const weAreProtected = ourDef.total > 0;

        const attacks = getCapturesAvailable(after, move.color);
        for (const cap of attacks) {
            if (cap.from !== move.to) continue;
            const targetVal = PIECE_VALUES[cap.captured] || 0;
            // Greater piece only: R=5, Q=9, K treated via in_check already
            if (targetVal >= 5 && weAreProtected) return true;
        }
        return false;
    }

    /**
     * Pin: our piece pressures an enemy unit so that if it moves, we can take
     * a greater piece behind it, or the king would be exposed.
     */
    function createsPin(before, move, after) {
        if (!['b', 'r', 'q'].includes(move.piece)) return null;
        const opp = move.color === 'w' ? 'b' : 'w';
        // Look along rays from move.to for enemy piece then greater piece/king beyond
        const dirs = move.piece === 'b'
            ? [[1,1],[1,-1],[-1,1],[-1,-1]]
            : move.piece === 'r'
            ? [[1,0],[-1,0],[0,1],[0,-1]]
            : [[1,1],[1,-1],[-1,1],[-1,-1],[1,0],[-1,0],[0,1],[0,-1]];
        const files = 'abcdefgh';
        const f0 = move.to.charCodeAt(0) - 97;
        const r0 = parseInt(move.to[1], 10);
        for (const [df, dr] of dirs) {
            let mid = null;
            for (let s = 1; s <= 7; s++) {
                const f = f0 + df * s;
                const r = r0 + dr * s;
                if (f < 0 || f > 7 || r < 1 || r > 8) break;
                const sq = files[f] + r;
                const p = after.get(sq);
                if (!p) continue;
                if (p.color === move.color) break;
                if (!mid) {
                    mid = { sq, type: p.type };
                    continue;
                }
                // Second enemy piece along the ray
                const midVal = PIECE_VALUES[mid.type] || 0;
                const backVal = PIECE_VALUES[p.type] || 0;
                if (p.type === 'k' || backVal > midVal) {
                    return 'pins the ' + (PIECE_NAMES[mid.type] || mid.type) + ' on ' + mid.sq;
                }
                break;
            }
        }
        return null;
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
        // Real fork (user rule): the forking piece cannot simply be captured,
        // and it attacks two or more greater pieces (N/B/R/Q/K).
        // Capturing a pawn and landing on a square that hits Q+N is a SACRIFICE, not a fork.
        if (move.piece !== 'n' && move.piece !== 'q' && move.piece !== 'b') return null;

        // If we just captured a pawn (or lower-value unit) and our piece is now en prise, not a fork
        const opp = move.color === 'w' ? 'b' : 'w';
        const ourOnTo = countDefenders(after, move.to, opp); // attackers of our piece = defenders from opp's view
        // attackersOfSquare counts who can capture on move.to — those are enemy attackers of our piece
        const enemyAttackers = attackersOfSquare(after, move.to, opp);
        const safe = enemyAttackers.length === 0;

        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to && PIECE_VALUES[c.captured] >= 3);

        // Check + piece is a classic fork pattern even if the checker can be taken carefully
        if (after.in_check() && captures.length >= 1) {
            return 'threatens a fork (check + attack)';
        }

        if (captures.length >= 2 && safe) {
            const names = captures.map(c => PIECE_NAMES[c.captured] || c.captured);
            return 'threatens a fork on ' + names.join(' and ');
        }

        // Capturing a pawn while attacking a queen is a sacrifice / tactic, not "a fork"
        if (move.captured === 'p' && captures.length >= 1 && !safe) {
            return null; // let isSacrifice / attacks handle it
        }
        return null;
    }

    /**
     * Who attacks a square (regardless of what sits on it).
     * chess.js only generates captures of ENEMY pieces, so we must temporarily
     * clear the square and place a dummy enemy unit before asking for moves.
     * Returns verbose move objects from attacking pieces.
     */
    function attackersOfSquare(game, sq, byColor) {
        try {
            const fen = game.fen();
            const temp = new Chess(fen);
            temp.remove(sq);
            const enemy = byColor === 'w' ? 'b' : 'w';
            // Dummy enemy unit so capture-moves to this square are generated
            temp.put({ type: 'p', color: enemy }, sq);
            const p2 = temp.fen().split(' ');
            p2[1] = byColor;
            p2[3] = '-';
            if (!temp.load(p2.join(' '))) return [];
            return temp.moves({ verbose: true }).filter(m => m.to === sq);
        } catch (e) {
            return [];
        }
    }

    /** Does the unit on fromSq attack toSq? (works for friendly targets too) */
    function attacksSquare(game, fromSq, byColor, toSq) {
        const attackers = attackersOfSquare(game, toSq, byColor);
        return attackers.some(m => m.from === fromSq);
    }

    /**
     * Count how a square is defended.
     * Returns { byPawn: n, byOfficer: n, total: n }
     * "Officer" = knight, bishop, rook, queen, king (not pawn).
     */
    function countDefenders(game, sq, defenderColor) {
        const caps = attackersOfSquare(game, sq, defenderColor);
        let byPawn = 0, byOfficer = 0;
        for (const c of caps) {
            if (c.piece === 'p') byPawn++;
            else byOfficer++;
        }
        return { byPawn, byOfficer, total: byPawn + byOfficer };
    }

    /**
     * STRICT attack rule (user):
     * - "Attack" only an unprotected piece (zero defenders).
     * - Never "attack" a lower-value piece that has any protection
     *   (e.g. knight does not "attack" a pawn guarded by anything).
     * - Never claim attack on something guarded by a pawn.
     */
    function pieceAttacksSomething(before, move, after) {
        if (before.in_check() && !after.in_check()) return null;

        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to);
        if (!captures.length) return null;
        const opp = move.color === 'w' ? 'b' : 'w';
        const ourVal = PIECE_VALUES[move.piece] || 0;

        const hanging = [];
        for (const cap of captures) {
            const def = countDefenders(after, cap.to, opp);
            if (def.total !== 0) continue;
            const targetVal = PIECE_VALUES[cap.captured] || 0;
            // Do not call attacking a cheaper unit "an attack" unless it is free
            // (already free here). Free pawns are ok to mention as hanging pawns.
            hanging.push(cap);
        }
        if (!hanging.length) return null;
        hanging.sort((a, b) => (PIECE_VALUES[b.captured] || 0) - (PIECE_VALUES[a.captured] || 0));
        const best = hanging[0];
        return 'attacks the unprotected ' + (PIECE_NAMES[best.captured] || best.captured) + ' on ' + best.to;
    }

    /**
     * Pressure rule (user, refined):
     * - Pieces (N/B/R/Q): we put pressure even if protected by a pawn.
     * - Pawns: NEVER pressure a pawn that is protected by another pawn.
     *   Pawn protected only by pieces (no pawn) → may say pressure.
     * - Unprotected targets are handled by pieceAttacksSomething ("attacks").
     */
    function putsPressureOn(before, move, after) {
        if (before.in_check() && !after.in_check()) return null;

        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to);
        const opp = move.color === 'w' ? 'b' : 'w';

        for (const cap of captures) {
            const target = after.get(cap.to);
            if (!target) continue;
            const def = countDefenders(after, cap.to, opp);

            // Already hanging → "attacks", not pressure
            if (def.total === 0) continue;

            // Pawn targets: only if NOT protected by a pawn
            if (target.type === 'p') {
                if (def.byPawn > 0) continue;
                return 'puts pressure on the pawn on ' + cap.to;
            }

            // Any piece (N/B/R/Q/K): pressure is fine even if pawn-defended
            return 'puts pressure on the ' + (PIECE_NAMES[target.type] || target.type) + ' on ' + cap.to;
        }
        return null;
    }

    /**
     * True if the piece we just moved to `to` can be captured next move.
     */
    function isEnPrise(after, move) {
        const opp = move.color === 'w' ? 'b' : 'w';
        return attackersOfSquare(after, move.to, opp).length > 0;
    }

    function protectsPiece(before, move, after) {
        // Priority: protect a friendly unit that was already under threat before this move.
        // Example: 2...Nc6 protects e5 which Nf3 was attacking.
        const opp = move.color === 'w' ? 'b' : 'w';
        const ourPieces = allOurPieces(after, move.color);

        // Squares our new piece attacks/defends from move.to
        // Use attacksSquare style: temporarily treat friendly as capturable
        const defendedSqs = new Set();
        const files = 'abcdefgh';
        for (const sq of ourPieces) {
            if (sq === move.to) continue;
            if (attacksSquare(after, move.to, move.color, sq)) {
                defendedSqs.add(sq);
            }
        }
        // Also squares we can "capture" (enemy) — not needed for protect

        // First: friendly piece that was threatened BEFORE and is now defended by us
        for (const sq of ourPieces) {
            if (sq === move.to) continue;
            if (!defendedSqs.has(sq)) continue;
            const wasThreatened = attackersOfSquare(before, sq, opp).length > 0;
            if (wasThreatened) {
                const piece = after.get(sq);
                return 'protects the ' + (PIECE_NAMES[piece.type] || piece.type) + ' on ' + sq;
            }
        }

        // Second: friendly piece currently under attack that we now protect
        for (const sq of ourPieces) {
            if (sq === move.to) continue;
            if (!defendedSqs.has(sq)) continue;
            if (attackersOfSquare(after, sq, opp).length > 0) {
                const piece = after.get(sq);
                return 'protects the ' + (PIECE_NAMES[piece.type] || piece.type) + ' on ' + sq;
            }
        }

        // Third: any valuable friendly piece (N/B/R/Q) we newly defend
        for (const sq of ourPieces) {
            if (sq === move.to) continue;
            if (!defendedSqs.has(sq)) continue;
            const piece = after.get(sq);
            if (!piece || piece.type === 'p' || piece.type === 'k') continue;
            const beforeDef = attackersOfSquare(before, sq, move.color).length > 0;
            // Even if previously defended, naming the protection is useful for queen moves
            if (move.piece === 'q' || !beforeDef) {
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
        // User: long diagonal if the piece controls about 5+ squares along a diagonal
        if (move.piece !== 'b' && move.piece !== 'q') return false;
        const dirs = [[1,1],[1,-1],[-1,1],[-1,-1]];
        const files = 'abcdefgh';
        const f0 = move.to.charCodeAt(0) - 97;
        const r0 = parseInt(move.to[1], 10);
        let best = 0;
        for (const [df, dr] of dirs) {
            let count = 0;
            for (let s = 1; s <= 7; s++) {
                const f = f0 + df * s;
                const r = r0 + dr * s;
                if (f < 0 || f > 7 || r < 1 || r > 8) break;
                count++;
                const p = after.get(files[f] + r);
                if (p) break; // blocked after counting the landing square idea; still count open path
            }
            if (count > best) best = count;
        }
        return best >= 4; // ~5 open squares feels like a long diagonal
    }

    /** Bishop on the castling path / eyeing f7-g8 or f2-g1 style prevents opponent castling comfort */
    function preventsCastling(before, move, after) {
        if (move.piece !== 'b' && move.piece !== 'q') return null;
        const opp = move.color === 'w' ? 'b' : 'w';
        // If opponent still has castling rights and our bishop attacks a key castling square
        const fen = after.fen().split(' ');
        const rights = fen[2] || '-';
        if (rights === '-') return null;
        const targets = opp === 'b'
            ? ['f8', 'g8', 'c8', 'd8', 'f7', 'g7']
            : ['f1', 'g1', 'c1', 'd1', 'f2', 'g2'];
        for (const sq of targets) {
            if (attacksSquare(after, move.to, move.color, sq)) {
                // Only claim if they still have that side's rights
                if (opp === 'b' && (rights.includes('k') || rights.includes('q'))) {
                    return 'restricts Black\'s castling';
                }
                if (opp === 'w' && (rights.includes('K') || rights.includes('Q'))) {
                    return 'restricts White\'s castling';
                }
            }
        }
        return null;
    }

    function preparesCastling(before, move) {
        // Bishop/knight leaving the back rank between king and rook
        if (!isDevelopment(before, move)) return false;
        if (!['b', 'n'].includes(move.piece)) return false;
        const back = BACK_RANK[move.color];
        if (move.from[1] !== String(back)) return false;
        // Still have castling rights
        const rights = before.fen().split(' ')[2] || '-';
        if (move.color === 'w' && !/[KQ]/.test(rights)) return false;
        if (move.color === 'b' && !/[kq]/.test(rights)) return false;
        return true;
    }

    function threatensCapture(before, move, after) {
        // Only threaten pieces that are unprotected or defended by a single officer (no pawn)
        const opp = move.color === 'w' ? 'b' : 'w';
        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to && PIECE_VALUES[c.captured] >= 3);
        const real = [];
        for (const c of captures) {
            const def = countDefenders(after, c.to, opp);
            if (def.byPawn > 0) continue; // pawn-defended → not a real threat to "win"
            if (def.total === 0 || (def.byOfficer === 1 && def.byPawn === 0)) {
                real.push(c);
            }
        }
        if (!real.length) return null;
        real.sort((a, b) => (PIECE_VALUES[b.captured] || 0) - (PIECE_VALUES[a.captured] || 0));
        const best = real[0];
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
        const file = move.to[0];
        const isDeep = (move.color === 'w' && rank >= 6) || (move.color === 'b' && rank <= 3);
        const isCornerish = (file === 'a' || file === 'b' || file === 'g' || file === 'h');
        if (!isDeep && !isCornerish) return false;

        const opp = move.color === 'w' ? 'b' : 'w';
        const attackers = getCapturesAvailable(after, opp).filter(c => c.to === move.to);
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
        return (attackers.length >= 1 && nearby >= 3) || (isCornerish && nearby >= 4);
    }

    /**
     * Detect when the opponent's queen is stuck in a corner / edge and
     * surrounded by our pieces — a classic trapping motif.
     */
    function detectsEnemyQueenTrap(after, move) {
        const opp = move.color === 'w' ? 'b' : 'w';
        const files = 'abcdefgh';
        let enemyQueenSq = null;
        for (let f = 0; f < 8; f++) {
            for (let r = 1; r <= 8; r++) {
                const sq = files[f] + r;
                const p = after.get(sq);
                if (p && p.type === 'q' && p.color === opp) {
                    enemyQueenSq = sq;
                    break;
                }
            }
            if (enemyQueenSq) break;
        }
        if (!enemyQueenSq) return null;

        const qf = enemyQueenSq[0];
        const qr = parseInt(enemyQueenSq[1], 10);
        const isEdge = (qf === 'a' || qf === 'h' || qr === 1 || qr === 8);
        const isCorner = (qf === 'a' || qf === 'h') && (qr === 1 || qr === 8);
        if (!isEdge && !isCorner) return null;

        // Count our pieces near the enemy queen
        let ourNearby = 0;
        const fIdx = qf.charCodeAt(0) - 97;
        for (let df = -2; df <= 2; df++) {
            for (let dr = -2; dr <= 2; dr++) {
                if (df === 0 && dr === 0) continue;
                const nf = files[fIdx + df];
                const nr = qr + dr;
                if (!nf || nr < 1 || nr > 8) continue;
                const p = after.get(nf + nr);
                if (p && p.color === move.color) ourNearby++;
            }
        }
        // Also count how many of our pieces attack the queen's square
        const attackers = getCapturesAvailable(after, move.color)
            .filter(c => c.to === enemyQueenSq).length;

        if ((isCorner && ourNearby >= 3) || (isEdge && ourNearby >= 4 && attackers >= 1)) {
            return 'the enemy queen is restricted on ' + enemyQueenSq +
                ' and may be trapable — watch for trapping motifs';
        }
        return null;
    }

    function isSpaceGainingPawn(before, move) {
        // User rule: space is gained when the pawn crosses the middle of the board,
        // or reaches the 4th rank (White) / 5th rank (Black). e6/d6/e3/d3 are NOT space.
        if (move.piece !== 'p') return false;
        const toRank = parseInt(move.to[1], 10);
        if (move.color === 'w') {
            // Must reach rank 4 or beyond (d4, e4, c4, … or further)
            return toRank >= 4;
        }
        // Black: rank 5 or below (d5, e5, …)
        return toRank <= 5;
    }

    function filesOpenedByPawnMove(before, move) {
        // Only when a pawn leaves a file (capture to another file).
        // Claim the FROM-file opens if no friendly pawn remains on it.
        // Do NOT claim the TO-file opens just because we captured there —
        // there may still be pawns on that file (e.g. fxe4 does not open the e-file).
        if (!move.captured || move.captured !== 'p') return [];
        const fromFile = move.from[0];
        const toFile = move.to[0];
        if (fromFile === toFile) return []; // same-file capture (rare)
        // After the move, is the from-file free of our pawns?
        const afterProbe = new Chess(before.fen());
        try { afterProbe.move(move); } catch (e) { return []; }
        let ourLeft = 0, theirLeft = 0;
        for (let r = 1; r <= 8; r++) {
            const p = afterProbe.get(fromFile + r);
            if (p && p.type === 'p') {
                if (p.color === move.color) ourLeft++;
                else theirLeft++;
            }
        }
        if (ourLeft === 0) return [fromFile];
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
        // Pawn "threatens" a piece only if that piece is not safely defended by a pawn
        const captures = getCapturesAvailable(after, move.color)
            .filter(c => c.from === move.to && c.piece === 'p');
        if (!captures.length) return null;
        const opp = move.color === 'w' ? 'b' : 'w';
        const useful = captures.filter(c => {
            const def = countDefenders(after, c.to, opp);
            return def.byPawn === 0; // can be real pressure / threat
        });
        if (!useful.length) return null;
        useful.sort((a, b) => (PIECE_VALUES[b.captured] || 0) - (PIECE_VALUES[a.captured] || 0));
        const best = useful[0];
        const def = countDefenders(after, best.to, opp);
        if (def.total === 0) {
            return 'attacks the unprotected ' + (PIECE_NAMES[best.captured] || best.captured) + ' on ' + best.to;
        }
        return 'puts pressure on the ' + (PIECE_NAMES[best.captured] || best.captured) + ' on ' + best.to;
    }

    /**
     * Classify a pawn push as passed / healthy-passed / not-passed.
     * Geometric pass is necessary but not sufficient for calling it "dangerous".
     */
    function classifyPassedPawn(before, move, after) {
        const result = { passed: false, healthy: false };
        if (!move || move.piece !== 'p') return result;

        const file = move.to[0];
        const rank = parseInt(move.to[1], 10);
        const us   = move.color;
        const opp  = us === 'w' ? 'b' : 'w';
        const checkFiles = [file];
        if (file > 'a') checkFiles.push(String.fromCharCode(file.charCodeAt(0) - 1));
        if (file < 'h') checkFiles.push(String.fromCharCode(file.charCodeAt(0) + 1));

        // Geometric pass: no enemy pawns on same or adjacent files ahead
        for (const f of checkFiles) {
            for (let r = 1; r <= 8; r++) {
                if (us === 'w' && r <= rank) continue;
                if (us === 'b' && r >= rank) continue;
                const p = after.get(f + r);
                if (p && p.type === 'p' && p.color === opp) return result; // not passed
            }
        }
        result.passed = true;

        // Health checks — a GM only gets excited about healthy passers
        // 1. Supported by a friendly pawn (or can be protected soon)
        const supported = isPawnSupportedByPawn(after, move.to, us);
        // 2. Not isolated (has a neighbour on an adjacent file)
        const isolated = isFileIsolated(after, file, us);
        // 3. Not blockaded by an enemy piece sitting directly in front
        const frontSq = file + (us === 'w' ? (rank + 1) : (rank - 1));
        let blockaded = false;
        if (frontSq[1] >= '1' && frontSq[1] <= '8') {
            const blocker = after.get(frontSq);
            if (blocker && blocker.color === opp) blockaded = true;
        }

        // Healthy if supported and not isolated, or already advanced and not blockaded
        const advanced = (us === 'w' && rank >= 5) || (us === 'b' && rank <= 4);
        result.healthy = (supported || advanced) && !isolated && !blockaded;
        return result;
    }

    function isPawnSupportedByPawn(game, sq, color) {
        const attacks = pawnAttackSquares(sq, color === 'w' ? 'b' : 'w'); // squares that can defend it
        // Actually: friendly pawns that attack this square
        const files = 'abcdefgh';
        const fIdx = sq.charCodeAt(0) - 97;
        const rank = parseInt(sq[1], 10);
        const dir = color === 'w' ? -1 : 1; // defender sits one rank behind
        for (const df of [-1, 1]) {
            const nf = files[fIdx + df];
            const nr = rank + dir;
            if (!nf || nr < 1 || nr > 8) continue;
            const p = game.get(nf + nr);
            if (p && p.type === 'p' && p.color === color) return true;
        }
        return false;
    }

    function isFileIsolated(game, file, color) {
        const left  = String.fromCharCode(file.charCodeAt(0) - 1);
        const right = String.fromCharCode(file.charCodeAt(0) + 1);
        for (const f of [left, right]) {
            if (f < 'a' || f > 'h') continue;
            for (let r = 1; r <= 8; r++) {
                const p = game.get(f + r);
                if (p && p.type === 'p' && p.color === color) return false;
            }
        }
        return true;
    }

    // Keep old name as thin wrapper for any remaining callers
    function isPassedPawnPush(before, move, after) {
        return classifyPassedPawn(before, move, after).passed;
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
        // a3, h3, a6, h6 (not fianchetto) — stop pins / Nh5 ideas
        const san = move.san.replace(/[+#]/g, '');
        const prophylaxis = new Set(['a3','h3','a6','h6']);
        return prophylaxis.has(san);
    }

    function prophylaxisLabel(move) {
        const san = move.san.replace(/[+#]/g, '');
        // Generic a/h pawn nudges — only when not already attacking a piece
        if (san === 'h3' || san === 'a3' || san === 'h6' || san === 'a6') {
            return 'prophylaxis on the rook file';
        }
        return 'prophylactic pawn move';
    }

    /**
     * Early g3/g6/b3/b6 while the neighbouring bishop is still on its home square
     * → preparing a fianchetto (user rule).
     */
    function fianchettoPrepLabel(before, move) {
        if (move.piece !== 'p') return null;
        const san = move.san.replace(/[+#]/g, '');
        const map = {
            g3: { bishop: 'f1', color: 'w', side: 'kingside' },
            b3: { bishop: 'c1', color: 'w', side: 'queenside' },
            g6: { bishop: 'f8', color: 'b', side: 'kingside' },
            b6: { bishop: 'c8', color: 'b', side: 'queenside' }
        };
        const info = map[san];
        if (!info || info.color !== move.color) return null;
        const b = before.get(info.bishop);
        if (b && b.type === 'b' && b.color === move.color) {
            return 'prepares to fianchetto the ' + info.side + ' bishop';
        }
        return null;
    }

    function isEarlyDevelopmentPrep(before, move) {
        // e3 / d3 / e6 / d6 in the opening — but only when the break is not already played
        const san = move.san.replace(/[+#]/g, '');
        if (san !== 'e3' && san !== 'd3' && san !== 'e6' && san !== 'd6') return false;
        const historyLen = before.history().length;
        if (historyLen >= 12) return false;
        // d3 with e4 already on the board is reinforcement, not a future e4-break prep
        if (san === 'd3') {
            const e4 = before.get('e4');
            if (e4 && e4.type === 'p' && e4.color === 'w') return false;
        }
        if (san === 'e3') {
            const d4 = before.get('d4');
            if (d4 && d4.type === 'p' && d4.color === 'w') return false;
        }
        if (san === 'd6') {
            const e5 = before.get('e5');
            if (e5 && e5.type === 'p' && e5.color === 'b') return false;
        }
        if (san === 'e6') {
            const d5 = before.get('d5');
            if (d5 && d5.type === 'p' && d5.color === 'b') return false;
        }
        return true;
    }

    /** d3 protecting e4, e3 protecting d4, etc. */
    function pawnReinforcesCentral(before, move, after) {
        const san = (move.san || '').replace(/[+#]/g, '');
        if (san === 'd3') {
            const e4 = after.get('e4');
            if (e4 && e4.type === 'p' && e4.color === move.color) {
                return 'protects the e4-pawn';
            }
        }
        if (san === 'e3') {
            const d4 = after.get('d4');
            if (d4 && d4.type === 'p' && d4.color === move.color) {
                return 'protects the d4-pawn';
            }
        }
        if (san === 'd6') {
            const e5 = after.get('e5');
            if (e5 && e5.type === 'p' && e5.color === move.color) {
                return 'protects the e5-pawn';
            }
        }
        if (san === 'e6') {
            const d5 = after.get('d5');
            if (d5 && d5.type === 'p' && d5.color === move.color) {
                return 'protects the d5-pawn';
            }
        }
        return null;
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
        return attackersOfSquare(game, sq, opp).length > 0;
    }

    function isOnlyPawnDefended(game, sq, defenderColor) {
        const caps = attackersOfSquare(game, sq, defenderColor);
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
            const seen = new Set();
            for (const r of result.reasons) {
                const key = r.toLowerCase();
                // Hard ban: never comment that a move "attacks a square"
                if (/attacks the [a-h][1-8] square/.test(key)) continue;
                if (/attacks the [a-h][1-8]$/.test(key)) continue;
                if (!seen.has(key)) {
                    seen.add(key);
                    parts.push(r);
                }
            }
        }

        // Important positional notes — nuanced, GM-style language
        if (result.positional) {
            const pos = result.positional;
            if (pos.hasBishopPair) parts.push('we have the bishop pair');
            if (pos.betterDevelopment) parts.push('we are ahead in development');
            // Space advantage only when reasons already mentioned a real space/centre claim
            // (avoid auto-tagging after captures that leave a hanging pawn)
            if (pos.spaceAdvantage && parts.some(p => /space|centre|center/.test(p))) {
                parts.push('we enjoy a space advantage');
            }
            if (pos.strongCentre && !parts.some(p => /centre|center/.test(p))) {
                parts.push('we control the centre');
            }

            // Isolated — still usually a long-term weakness, keep the teaching note
            if (pos.isolatedPawns && pos.isolatedPawns.length) {
                parts.push('isolated pawn on ' + pos.isolatedPawns.join(',') +
                    ' (no neighbouring pawns — often a long-term target; avoid unnecessary piece trades)');
            }

            // Doubled pawns — only if not created by a capture that leaves them hanging
            // (user: never call doubled when the pawn can be taken next move)
            const justExchanged = parts.some(p => /exchange|releases the tension/.test(p));
            if (!justExchanged) {
                if (pos.doubledUseful && pos.doubledUseful.length) {
                    parts.push('doubled pawns on ' + pos.doubledUseful.join(',') +
                        ' that usefully control key squares and restrict the opponent');
                }
                if (pos.doubledWeak && pos.doubledWeak.length) {
                    parts.push('weak doubled pawns on ' + pos.doubledWeak.join(',') +
                        ' (fixed and hard to advance)');
                }
                if ((!pos.doubledUseful || !pos.doubledUseful.length) &&
                    (!pos.doubledWeak || !pos.doubledWeak.length) &&
                    pos.doubledPawns && pos.doubledPawns.length) {
                    parts.push('doubled pawns on ' + pos.doubledPawns.join(','));
                }
            }

            if (pos.pawnMajority) parts.push('pawn majority on the ' + pos.pawnMajority + ' favours us');
            if (pos.opponentMajority) parts.push('they have a pawn majority on the ' + pos.opponentMajority);

            // King safety comments suppressed unless a concrete mating net / check sequence exists.
            // Do not say "paths to attack" — user rule.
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
