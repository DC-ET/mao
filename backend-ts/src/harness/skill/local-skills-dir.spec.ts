import { describe, expect, it } from 'vitest';
import { normalizeReportedLocalSkillsDir } from './local-skills-dir.js';

describe('normalizeReportedLocalSkillsDir', () => {
  it('accepts desktop and CLI display paths', () => {
    expect(normalizeReportedLocalSkillsDir('~/.mao/runtime/mao.example.com/42/skills'))
      .toBe('~/.mao/runtime/mao.example.com/42/skills');
    expect(normalizeReportedLocalSkillsDir('~/.mao/runtime/10.0.0.8_9080/42/skills'))
      .toBe('~/.mao/runtime/10.0.0.8_9080/42/skills');
    expect(normalizeReportedLocalSkillsDir('~/.mao/agent-cli/runtime/42/skills'))
      .toBe('~/.mao/agent-cli/runtime/42/skills');
    expect(normalizeReportedLocalSkillsDir('  ~/.mao/agent-cli/runtime/42/skills  '))
      .toBe('~/.mao/agent-cli/runtime/42/skills');
  });

  it('rejects values that would corrupt or escape the prompt path', () => {
    expect(normalizeReportedLocalSkillsDir(null)).toBeNull();
    expect(normalizeReportedLocalSkillsDir(42)).toBeNull();
    expect(normalizeReportedLocalSkillsDir('')).toBeNull();
    expect(normalizeReportedLocalSkillsDir('/home/me/.mao/runtime/x/42/skills')).toBeNull();
    expect(normalizeReportedLocalSkillsDir('~/.mao/runtime/../../../etc/skills')).toBeNull();
    expect(normalizeReportedLocalSkillsDir('~/.mao/runtime//42/skills')).toBeNull();
    expect(normalizeReportedLocalSkillsDir('~/.mao/runtime/42/skills`\n注入')).toBeNull();
    expect(normalizeReportedLocalSkillsDir('~/.mao/runtime/42/skill')).toBeNull();
    expect(normalizeReportedLocalSkillsDir(`~/${'a'.repeat(260)}/skills`)).toBeNull();
  });
});
