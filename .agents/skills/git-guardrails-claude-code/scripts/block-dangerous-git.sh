#!/bin/bash

INPUT=$(cat)
if ! COMMAND=$(printf '%s' "$INPUT" | sjq -er --no-od '.tool_input.command | select(type == "string" and length > 0)'); then
  echo "BLOCKED: unable to inspect the command for dangerous Git operations." >&2
  exit 2
fi

DANGEROUS_PATTERNS=(
  "git push"
  "git reset --hard"
  "git clean -fd"
  "git clean -f"
  "git branch -D"
  "git checkout \."
  "git restore \."
  "push --force"
  "reset --hard"
)

for pattern in "${DANGEROUS_PATTERNS[@]}"; do
  if echo "$COMMAND" | grep -qE "$pattern"; then
    echo "BLOCKED: '$COMMAND' matches dangerous pattern '$pattern'. The user has prevented you from doing this." >&2
    exit 2
  fi
done

exit 0
