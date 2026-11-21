import { test } from "node:test";
import assert from "node:assert/strict";
import { WINDOW_1M, WINDOW_DEFAULT, inferWindow, modelFlag, windowFor } from "./contextWindow.js";

test("transcript attachment with [1m] means 1M", () => {
  assert.deepEqual(windowFor({ prompt: 50_000, transcriptModel: "claude-opus-5-5[1m]" }), {
    window: WINDOW_1M,
    source: "transcript",
  });
});

test("--model wins over the host default", () => {
  assert.deepEqual(windowFor({ prompt: 50_000, startModel: "opus[1m]", hostModel: "sonnet" }), {
    window: WINDOW_1M,
    source: "--model",
  });
  assert.deepEqual(windowFor({ prompt: 50_000, startModel: "opus", hostModel: "opus[1m]" }), {
    window: WINDOW_DEFAULT,
    source: "--model",
  });
});

test("no --model falls back to the host default (Studio feed-tests, 8898b6d7)", () => {
  // started before settings.json switched to opus[1m], so the attachment is
  // plain; /context inside the session reported 123.7k / 1m (12%)
  const w = windowFor({ prompt: 123_667, transcriptModel: "claude-opus-5-5", hostModel: "opus[1m]" });
  assert.deepEqual(w, { window: WINDOW_1M, source: "settings" });
  assert.equal(Math.round((123_667 / w.window) * 100), 12);
});

test("plain model everywhere stays 200k", () => {
  assert.deepEqual(windowFor({ prompt: 50_000, transcriptModel: "claude-opus-5-5", hostModel: "opus" }), {
    window: WINDOW_DEFAULT,
    source: "transcript",
  });
  assert.deepEqual(windowFor({ prompt: 50_000 }), { window: WINDOW_DEFAULT, source: "default" });
});

test("a prompt above 200k proves 1M", () => {
  assert.deepEqual(windowFor({ prompt: 250_000, startModel: "opus" }), { window: WINDOW_1M, source: "prompt" });
});

test("inferWindow: desktop and Fable are 1M without a suffix", () => {
  assert.equal(inferWindow("claude-opus-5-5", "claude-desktop"), WINDOW_1M);
  assert.equal(inferWindow("claude-fable-5-1", "cli"), WINDOW_1M);
  assert.equal(inferWindow("claude-opus-5-5", "cli"), WINDOW_DEFAULT);
});

test("modelFlag reads both flag forms", () => {
  assert.equal(modelFlag(["-n", "x", "--model", "opus[1m]"]), "opus[1m]");
  assert.equal(modelFlag(["--model=sonnet"]), "sonnet");
  assert.equal(modelFlag(["--bg"]), undefined);
  assert.equal(modelFlag(undefined), undefined);
});
