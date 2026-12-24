import { writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';

// Keep structured test identifiers and durations, not assertion output or subprocess logs.
export default class VerificationReporter {
  onTestRunEnd(modules, unhandledErrors) {
    const files = modules.map(m => ({
      file: relative(process.cwd(), m.moduleId).split(sep).join('/'),
      durationMs: Math.round(m.diagnostic().duration),
      failed: m.state() === 'failed',
      passed: [...m.children.allTests('passed')].length,
      failedCases: [...m.children.allTests('failed')].map(t => t.fullName),
    }));
    writeFileSync(process.env.STORMIC_TEST_REPORT || process.env.BRAINSTORMIC_TEST_REPORT, JSON.stringify({ files, unhandled: unhandledErrors.length }));
  }
}
