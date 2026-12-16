/**
 * Chess Principles & Heuristics
 * Collection of positional and tactical guidelines
 * for evaluation, annotation, and teaching.
 */

const chessPrinciples = {

  // ========== Piece Improvement ==========
  pieceImprovement: [
    {
      id: 1,
      rule: "If a bishop, rook or knight moves to a new square where it controls more squares (not counting the squares protected by a pawn) we say we improve the knight or piece. If it attacks a bigger piece, we improve with tempo."
    }
  ],

  // ========== Pawn Structures ==========
  pawnStructures: [
    {
      id: 2,
      rule: "If a pawn has no opposing pawns on its file or adjacent files, it is a passed pawn. If that pawn has a neighboring pawn, it is a strong passed pawn, especially when it is about leaving the 4th rank."
    },
    {
      id: 3,
      rule: "If a side has a d-pawn with no adjacent pawns on e or c, it is an isolated queen's pawn. We have to be careful with that structure, avoiding trading pieces as its weakness becomes pronounced with more trades."
    }
  ],

  // ========== Protection & Defense ==========
  protection: [
    {
      id: 4,
      rule: "A piece doesn't really protect another piece that is protected by a second piece, except there is more than one attacker."
    },
    {
      id: 8,
      rule: "We put pressure on pieces that aren't protected by a pawn."
    }
  ],

  // ========== King Safety & Attacks ==========
  kingSafety: [
    {
      id: 5,
      rule: "When two or more pieces point to a square that is immediately surrounding the king, the king is in slight danger — it's a likely attack."
    },
    {
      id: 6,
      rule: "If there are about 3 pieces pointing at the immediate squares surrounding the king, it's a strong attack on the king with mating threats."
    }
  ],

  // ========== Rook Coordination ==========
  rookCoordination: [
    {
      id: 7,
      rule: "You only connect rooks when there is absolutely nothing between the two rooks after the piece has moved."
    },
    {
      id: 9,
      rule: "A rook doesn't really control the 1st–6th ranks. It only controls the 7th and 8th ranks."
    }
  ],

  // ========== Bishop Pair ==========
  bishopPair: [
    {
      id: 10,
      rule: "If we have two bishops and our opponent does not, and neither of the bishops can be exchanged or captured on their next move, we have the bishop pair."
    }
  ],

  // ========== Knight Maneuvering ==========
  knightManeuvering: [
    {
      id: 11,
      rule: "If we move our knight to d2, e2, e7 or d5 we are likely to maneuver the knight to a better square soon."
    }
  ],

  // ========== Endgame Principles ==========
  endgame: [
    {
      id: 12,
      rule: "When the pieces are few or when there are no queens, and our king has not castled, it is better for the endgame."
    }
  ]
};

// Flattened list for easy iteration / export
const allPrinciples = Object.values(chessPrinciples).flat();

// Export for use in modules
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { chessPrinciples, allPrinciples };
}

export { chessPrinciples, allPrinciples };
