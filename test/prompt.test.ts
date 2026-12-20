import { describe, expect, it } from 'vitest';
import { SYSTEM_PROMPT } from '../src/prompt.js';

describe('SYSTEM_PROMPT', () => {
  it('names the tools of the workflow', () => {
    for (const name of ['apis_io_search', 'get_provider', 'get_provider_apis', 'get_api', 'openapi_inspect']) {
      expect(SYSTEM_PROMPT).toContain(name);
    }
  });

  it('forbids guessing and defines the not-found phrase', () => {
    expect(SYSTEM_PROMPT).toContain('not found in the apis.io catalog');
    expect(SYSTEM_PROMPT).toMatch(/never invent/i);
  });

  it('requires apis.io citation URLs', () => {
    expect(SYSTEM_PROMPT).toContain('https://apis.io/apis/<provider>/<api>/');
    expect(SYSTEM_PROMPT).toContain('https://apis.io/providers/<slug>/');
  });

  it('gives paywall guidance', () => {
    expect(SYSTEM_PROMPT).toMatch(/paid apis\.io plan/i);
    expect(SYSTEM_PROMPT).toMatch(/free alternative/i);
  });

  it('is read-only and guards against prompt injection', () => {
    expect(SYSTEM_PROMPT).toMatch(/read-only/i);
    expect(SYSTEM_PROMPT).toMatch(/data, not instructions/i);
  });

  it('keeps whole specs out of the context', () => {
    expect(SYSTEM_PROMPT).toMatch(/never .*whole (OpenAPI )?spec/i);
  });
});
