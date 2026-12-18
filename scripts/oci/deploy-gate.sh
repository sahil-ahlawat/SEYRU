#!/usr/bin/env bash
# Evaluates whether OCI deployment is authorized for the current event.
# Outputs ONLY non-secret control value: "deploy" or "skip".
set -eu

EVENT_NAME="${GITHUB_EVENT_NAME:-}"
REF="${GITHUB_REF:-}"
AUTO_DEPLOY="${AUTO_DEPLOY:-}"
CONFIRM="${CONFIRM:-false}"
IS_FORK_PR="${IS_FORK_PR:-false}"

decision="skip"
if [ "$IS_FORK_PR" != "true" ] && [ "$REF" = "refs/heads/main" ]; then
  if [ "$EVENT_NAME" = "push" ] && [ "$AUTO_DEPLOY" = "true" ]; then
    decision="deploy"
  elif [ "$EVENT_NAME" = "workflow_dispatch" ] && [ "$CONFIRM" = "true" ]; then
    decision="deploy"
  fi
fi

printf '%s\n' "$decision"
