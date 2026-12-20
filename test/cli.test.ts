import { describe, expect, it } from 'vitest';
import { HELP_TEXT, parseArgs } from '../src/args.js';

describe('parseArgs', () => {
  it('no args -> repl', () => {
    expect(parseArgs([])).toEqual({ kind: 'repl' });
  });

  it('--repl -> repl', () => {
    expect(parseArgs(['--repl'])).toEqual({ kind: 'repl' });
  });

  it('positional words -> one-shot prompt', () => {
    expect(parseArgs(['What', 'APIs', 'does', 'Stripe', 'publish?'])).toEqual({
      kind: 'ask',
      prompt: 'What APIs does Stripe publish?',
    });
  });

  it('--model <id> and --model=<id>', () => {
    expect(parseArgs(['--model', 'openai/gpt-5', 'hi'])).toEqual({ kind: 'ask', prompt: 'hi', model: 'openai/gpt-5' });
    expect(parseArgs(['hi', '--model=openai/gpt-5'])).toEqual({ kind: 'ask', prompt: 'hi', model: 'openai/gpt-5' });
    expect(parseArgs(['--repl', '--model', 'x/y'])).toEqual({ kind: 'repl', model: 'x/y' });
  });

  it('--help / -h', () => {
    expect(parseArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseArgs(['-h', 'ignored'])).toEqual({ kind: 'help' });
    expect(HELP_TEXT).toContain('--model');
    expect(HELP_TEXT).toContain('--repl');
    expect(HELP_TEXT).toContain('OPENROUTER_API_KEY');
  });

  it('errors on missing --model value, unknown flags and repl+prompt', () => {
    expect(parseArgs(['--model'])).toMatchObject({ kind: 'error', message: expect.stringContaining('--model') });
    expect(parseArgs(['--model', '--repl'])).toMatchObject({ kind: 'error' });
    expect(parseArgs(['--wat'])).toMatchObject({ kind: 'error', message: expect.stringContaining('--wat') });
    expect(parseArgs(['--repl', 'hi'])).toMatchObject({ kind: 'error' });
  });

  it('-- ends flag parsing', () => {
    expect(parseArgs(['--', '--weird', 'question'])).toEqual({ kind: 'ask', prompt: '--weird question' });
  });

  it('blank prompt -> repl', () => {
    expect(parseArgs(['   '])).toEqual({ kind: 'repl' });
  });
});
