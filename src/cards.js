const columnRanges = [
  [1, 15],
  [16, 30],
  [31, 45],
  [46, 60],
  [61, 70],
];

function randomFor(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function getCardBoard(cardNumber) {
  if (!Number.isInteger(cardNumber) || cardNumber < 1 || cardNumber > 600) {
    throw new RangeError('Card number must be between 1 and 600.');
  }

  const random = randomFor(cardNumber * 2654435761);
  const columns = columnRanges.map(([min, max], column) => {
    const values = Array.from({ length: max - min + 1 }, (_, index) => min + index);
    for (let index = values.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(random() * (index + 1));
      [values[index], values[swapIndex]] = [values[swapIndex], values[index]];
    }
    return values.slice(0, 5).sort((left, right) => left - right);
  });

  return Array.from({ length: 5 }, (_, row) =>
    Array.from({ length: 5 }, (_, column) => (row === 2 && column === 2 ? null : columns[column][row])),
  );
}

export function hasWinningPattern(board, markedNumbers, calledNumbers) {
  const marked = new Set(markedNumbers);
  const called = new Set(calledNumbers);
  const isMarked = (row, column) => {
    const number = board[row][column];
    return number === null || (marked.has(number) && called.has(number));
  };

  const patterns = [
    ...Array.from({ length: 5 }, (_, row) =>
      Array.from({ length: 5 }, (_, column) => [row, column]),
    ),
    ...Array.from({ length: 5 }, (_, column) =>
      Array.from({ length: 5 }, (_, row) => [row, column]),
    ),
    Array.from({ length: 5 }, (_, index) => [index, index]),
    Array.from({ length: 5 }, (_, index) => [index, 4 - index]),
    [[0, 0], [0, 4], [4, 0], [4, 4]],
  ];

  return patterns.some((pattern) => pattern.every(([row, column]) => isMarked(row, column)));
}

export function numberColumn(number) {
  if (number >= 1 && number <= 15) return 'B';
  if (number >= 16 && number <= 30) return 'I';
  if (number >= 31 && number <= 45) return 'N';
  if (number >= 46 && number <= 60) return 'G';
  if (number >= 61 && number <= 70) return 'O';
  throw new RangeError('Called number must be between 1 and 70.');
}
