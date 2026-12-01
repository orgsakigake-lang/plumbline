#!/bin/sh
# Prints a stable summary (issue titles, instance counts, files; line numbers dropped) of an Aderyn markdown report.
# Aderyn has no inline suppression, so CI compares this against the triaged baseline.
grep -E '^## [HL]-[0-9]+:|Found Instances|^- Found in ' "$1" | sed -E 's#\(\.\./[^)]*\)##; s#<details><summary>##; s#</summary>##; s# \[Line: [0-9]+\]##'
