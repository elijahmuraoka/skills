#!/usr/bin/env bun
// Retained as a compatibility entry point for older runbooks.
//
// Registry migration is now automatic inside readRegistry(). Reconciliation is
// socket- and server-incarnation-aware and must run through the sessions CLI,
// which owns the registry lock and effective socket selection.

console.log(
  'No action needed: registry migration is automatic. ' +
  'Run `tomoji sessions list [--socket <name>]` to reconcile one tmux server.',
);
