#!/bin/sh
# Prints a stable summary of an Aderyn markdown report: issue titles, instance counts and one
# `file [Line: N]` entry per instance. Aderyn has no inline suppression, so CI compares this against the
# triaged baseline; line numbers are kept so a swapped finding is caught (a src edit that shifts lines
# means regenerating aderyn-baseline.txt together with docs/slither-triage.md).
grep -E '^## [HL]-[0-9]+:|Found Instances|^- Found in ' "$1" | sed -E 's#(\[Line: [0-9]+\])\([^)]*\)#\1#; s#<details><summary>##; s#</summary>##'
