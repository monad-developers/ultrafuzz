export const rulesOfTheLint = [
  "no-comment",
  "no-unknown-file-type",
  "no-invisible-character",
  "no-type-assertion",
  "no-non-null",
  "no-any",
  "no-console",
  "no-long-name",
  "no-third-parameter",
  "no-boolean-parameter",
  "no-focused-test",
  "no-unconditional-skip",
  "no-test-only-export",
  "no-unused-export",
  "no-stale-exception",
  "no-open-record",
  "no-raw-file-call",
  "fresh-layer-in-helper",
  "no-raw-git-call",
  "no-missing-path",
  "no-dead-link",
  "no-unknown-name",
  "no-unknown-command",
  "no-unknown-option"
] as const

export type Rule = (typeof rulesOfTheLint)[number]
