import test from 'node:test';
import assert from 'node:assert/strict';
import { getCardBoard, hasWinningPattern, numberColumn } from '../src/cards.js';
import { validateCardNumbers } from '../src/gameEngine.js';

test('cards are deterministic and use the exact BINGO number ranges', () => {
  const first = getCardBoard(42);
  assert.deepEqual(getCardBoard(42), first);
  assert.equal(first[2][2], null);
  for (const column of [0, 1, 2, 3, 4]) {
    const values = first.map((row) => row[column]).filter((value) => value !== null);
    const min = [1, 16, 31, 46, 61][column];
    const max = [15, 30, 45, 60, 70][column];
    assert.ok(values.every((value) => value >= min && value <= max));
    assert.equal(new Set(values).size, values.length);
  }
});

test('winning patterns include rows, columns, both diagonals, and corners', () => {
  const board = getCardBoard(8);
  const called = board.flat().filter((number) => number !== null);
  assert.equal(hasWinningPattern(board, [board[0][0], board[0][1], board[0][2], board[0][3], board[0][4]], called), true);
  assert.equal(hasWinningPattern(board, [board[0][0], board[1][0], board[2][0], board[3][0], board[4][0]], called), true);
  assert.equal(hasWinningPattern(board, [board[0][0], board[1][1], board[3][3], board[4][4]], called), true);
  assert.equal(hasWinningPattern(board, [board[0][4], board[1][3], board[3][1], board[4][0]], called), true);
  assert.equal(hasWinningPattern(board, [board[0][0], board[0][4], board[4][0], board[4][4]], called), true);
  assert.equal(hasWinningPattern(board, [], called.slice(0, 5)), false);
});

test('a winning pattern requires each non-free cell to be marked and called', () => {
  const board = getCardBoard(19);
  const row = board[0].filter((number) => number !== null);
  assert.equal(hasWinningPattern(board, row, row.slice(0, 4)), false);
  assert.equal(hasWinningPattern(board, row.slice(0, 4), row), false);
});

test('called-number columns use B 1-15 through O 61-70', () => {
  assert.deepEqual([1, 16, 31, 46, 61, 70].map(numberColumn), ['B', 'I', 'N', 'G', 'O', 'O']);
  assert.throws(() => numberColumn(71), RangeError);
  assert.throws(() => getCardBoard(601), RangeError);
});

test('a room entry can select up to three valid cards', () => {
  assert.deepEqual(validateCardNumbers([42]), [42]);
  assert.deepEqual(validateCardNumbers([42, 43, 44]), [42, 43, 44]);
  assert.throws(() => validateCardNumbers([]), /between one and three cards/);
  assert.throws(() => validateCardNumbers([42, 43, 44, 45]), /between one and three cards/);
  assert.throws(() => validateCardNumbers([42, 42]), /unique integers from 1 to 600/);
  assert.throws(() => validateCardNumbers([601]), /unique integers from 1 to 600/);
});
