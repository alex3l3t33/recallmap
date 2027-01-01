import test from "node:test";
import assert from "node:assert/strict";
import { planReviewSession } from "./session-plan.bundle.mjs";

const notes = [510, 100, 300, 200].map((estimatedSeconds, id) => ({ id, estimatedSeconds }));

test("fits within five minutes while keeping priority among notes that fit", () => {
  const plan = planReviewSession(notes, 300);
  assert.deepEqual(plan.notes.map(note => note.id), [1, 3]);
  assert.equal(plan.estimatedSeconds, 300);
  assert.deepEqual(notes.map(note => note.id), [0, 1, 2, 3]);
});

test("full queue includes a long first note and all subsequent notes", () => {
  assert.deepEqual(planReviewSession(notes, null), { notes, estimatedSeconds: 1110 });
});

test("does not substitute an over-budget note or fill an empty queue", () => {
  assert.deepEqual(planReviewSession(notes, 99), { notes: [], estimatedSeconds: 0 });
  assert.deepEqual(planReviewSession([], 300), { notes: [], estimatedSeconds: 0 });
});
