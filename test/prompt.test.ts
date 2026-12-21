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

  it('covers every paywall shape: gated fields, HTTP 402, upgrade_required, detail.plans (R1-IMP2)', () => {
    expect(SYSTEM_PROMPT).toContain('gated:true');
    expect(SYSTEM_PROMPT).toContain('company_size');
    expect(SYSTEM_PROMPT).toContain('402');
    expect(SYSTEM_PROMPT).toContain('upgrade_required');
    expect(SYSTEM_PROMPT).toContain('detail.plans');
    expect(SYSTEM_PROMPT).toContain('https://apis.io/developer/plans/');
    expect(SYSTEM_PROMPT).toMatch(/do not retry/i);
    expect(SYSTEM_PROMPT).toMatch(/never (invent|fabricate|guess)[^.]*gated/i);
  });

  it('warns that results can be huge and steers to fields/summary views (R1-IMP2)', () => {
    expect(SYSTEM_PROMPT).toMatch(/results can be (huge|very large)/i);
    expect(SYSTEM_PROMPT).toContain('fields');
    expect(SYSTEM_PROMPT).toContain('view');
    expect(SYSTEM_PROMPT).toContain('summary');
    expect(SYSTEM_PROMPT).toMatch(/never request include=\["content"\]/i);
    expect(SYSTEM_PROMPT).toMatch(/view="?full/i);
  });

  it('explains the aid format and artifact lookups (R1-IMP2)', () => {
    expect(SYSTEM_PROMPT).toMatch(/aid[^.]*provider:api-slug/);
    expect(SYSTEM_PROMPT).toMatch(/taken from (the )?search results/i);
    expect(SYSTEM_PROMPT).toContain("find_artifacts");
    expect(SYSTEM_PROMPT).toContain("type='mcp'");
    expect(SYSTEM_PROMPT).toContain("type='openapis'");
  });

  it('restricts where spec URLs come from and forbids leaking conversation into URLs (I6)', () => {
    expect(SYSTEM_PROMPT).toMatch(/never (fetch|pass)[^.]*specUrl[^.]*(did not come from|not come from)/i);
    expect(SYSTEM_PROMPT).toMatch(/get_openapi|get_api|get_api_artifacts/);
    expect(SYSTEM_PROMPT).toMatch(/never include (any )?conversation content in any URL/i);
    expect(SYSTEM_PROMPT).toContain('untrusted_spec_data');
  });

  it('is read-only and guards against prompt injection', () => {
    expect(SYSTEM_PROMPT).toMatch(/read-only/i);
    expect(SYSTEM_PROMPT).toMatch(/data, not instructions/i);
  });

  it('keeps whole specs out of the context', () => {
    expect(SYSTEM_PROMPT).toMatch(/never .*whole (OpenAPI )?spec/i);
  });
});
