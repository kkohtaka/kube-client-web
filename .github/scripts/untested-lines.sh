#!/usr/bin/env bash
# Lists the lines of src/ that a pull request adds or changes and that no unit
# test runs.
#
#   untested-lines.sh <base> <head>
#
# Reads the lines from git diff between the merge base of the two commits and
# <head>, and whether a test runs them from the lcov report that
# pnpm test:coverage writes. <head> has to be the commit the tests ran on, or
# the line numbers do not match. A line the report does not list, such as a
# comment or a type, is not counted: nothing in it runs.
#
# Writes the complete list to $GITHUB_STEP_SUMMARY when that is set and to
# standard output otherwise, and an annotation on the first lines, as many as
# a step shows. It only reports: the exit status is 0 whatever it finds, and
# not 0 only when it cannot look, for example without a report or without a
# merge base.
#
# UNTESTED_LCOV    the lcov report, coverage/lcov.info unless set
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <base> <head>" >&2
  exit 2
fi

base=$1
head=$2
lcov=${UNTESTED_LCOV:-coverage/lcov.info}
# GitHub shows ten annotations of each kind for a step.
max_annotations=10

# An empty report would make every line look unmeasured.
if [ ! -s "$lcov" ]; then
  echo "::error::$lcov is missing or empty; run pnpm test:coverage first."
  exit 1
fi

# Links to the lines on GitHub, when run there.
blob=
if [ -n "${GITHUB_SERVER_URL:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ]; then
  blob="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/blob/$head"
fi

# The file names reach the summary and the workflow commands, so a name that
# is more than letters, digits and ._/- is reported as such and not printed.
# Git quotes an unusual name, which then fails this too. A deleted file has no
# lines left to run.
diff=$(git diff --unified=0 --no-color --no-ext-diff --diff-filter=d "$base...$head" -- \
  'src/*.ts' ':(exclude)src/*.test.ts')

report=$(awk -v blob="$blob" -v max_annotations="$max_annotations" '
  function flush_range() {
    if (start == "") return
    text = (start == prev) ? start : start "–" prev
    anchor = (start == prev) ? "#L" start : "#L" start "-L" prev
    cell = (blob == "") ? text : "[" text "](" blob "/" file anchor ")"
    row[file] = (row[file] == "") ? cell : row[file] ", " cell
    if (annotations < max_annotations) {
      printf "::notice file=%s,line=%d,endLine=%d,title=No unit test runs this::Added or changed in this pull request, and no unit test runs it.\n", file, start, prev
      annotations++
    }
    ranges++
    start = ""
  }

  # The lcov report: whether each line that can run did.
  FILENAME == ARGV[1] {
    if (/^SF:/) { sf = substr($0, 4); measured[sf] = 1 }
    else if (/^DA:/) { split(substr($0, 4), da, ","); hits[sf, da[1] + 0] = da[2] + 0 }
    next
  }

  # The lines of a hunk, some of which may look like a header: with no
  # context, an added "++ x" reads "+++ x".
  left_old > 0 || left_new > 0 {
    c = substr($0, 1, 1)
    if (c == "-") left_old--
    else if (c == "+") left_new--
    next
  }

  /^\+\+\+ / {
    flush_range()
    file = substr($0, 7)
    if ($0 !~ /^\+\+\+ b\// || file !~ /^src\/[A-Za-z0-9._\/-]+$/) {
      odd++
      file = ""
    } else if (!(file in measured)) {
      unmeasured[++unmeasured_files] = file
    }
    next
  }

  /^@@ / {
    # @@ -a,b +c,d @@: b lines from line a go, d lines from line c come; a
    # count left out is one.
    split($2, minus, ",")
    left_old = (2 in minus) ? minus[2] + 0 : 1
    split($3, plus, ",")
    first = substr(plus[1], 2) + 0
    count = (2 in plus) ? plus[2] + 0 : 1
    left_new = count
    if (file == "" || !(file in measured)) next
    for (n = first; n < first + count; n++) {
      if (!((file, n) in hits)) continue
      changed_lines++
      if (hits[file, n] > 0) continue
      untested++
      if (start != "" && n == prev + 1) { prev = n; continue }
      flush_range()
      start = n; prev = n
      if (!(file in row)) order[++files] = file
    }
    next
  }

  END {
    flush_range()
    print "## Changed lines no unit test runs"
    print ""
    if (changed_lines == 0) {
      print "This pull request adds or changes no line of `src/` that the unit tests measure."
    } else if (untested == 0) {
      printf "A unit test runs every one of the %d lines of `src/` that this pull request adds or changes and that can run.\n", changed_lines
    } else {
      printf "No unit test runs %d of the %d lines of `src/` that this pull request adds or changes and that can run.\n", untested, changed_lines
      print ""
      print "| File | Lines |"
      print "|---|---|"
      for (i = 1; i <= files; i++) printf "| `%s` | %s |\n", order[i], row[order[i]]
      print ""
      print "Lines that only the end-to-end suites run are listed too: they are not measured."
      if (ranges > max_annotations) {
        print ""
        printf "The first %d of these %d ranges are annotated on the diff; this list has them all.\n", max_annotations, ranges
      }
    }
    if (unmeasured_files > 0) {
      line = "`" unmeasured[1] "`"
      for (i = 2; i <= unmeasured_files; i++) line = line ", `" unmeasured[i] "`"
      print ""
      print "Not measured, so not checked: " line "."
    }
    if (odd > 0) {
      print ""
      printf "%d changed file(s) with an unusual name not checked.\n", odd
    }
  }
' "$lcov" - <<<"$diff")

# The annotations go to standard output, where GitHub reads them; the rest is
# the summary.
grep '^::notice ' <<<"$report" || true
summary=$(grep -v '^::notice ' <<<"$report")
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "$summary" >>"$GITHUB_STEP_SUMMARY"
fi
echo "$summary"
