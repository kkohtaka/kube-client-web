#!/usr/bin/env bash
# Checks untested-lines.sh against a small repository and lcov report made up
# here, without running any tests.
#
#   untested-lines.test.sh
set -euo pipefail

script=$(cd "$(dirname "$0")" && pwd)/untested-lines.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"

git init --quiet --initial-branch=main
git config user.name test
git config user.email test@example.com
mkdir src
printf '%s\n' a b c d e f g h >src/kept.ts
printf '%s\n' x >src/gone.ts
printf '%s\n' p q r s >src/trimmed.ts
git add . && git commit --quiet -m base
base=$(git rev-parse HEAD)

# kept.ts: line 2 changed, lines 5 to 7 and 9 added, and line 10 added with
# text that looks like a file header in a diff. new.ts: a new file. trimmed.ts:
# lines only removed. The test, the file the report does not measure and the
# file with a space in its name must not be listed.
printf '%s\n' a B c d E F G h I '++ y' >src/kept.ts
printf '%s\n' p s >src/trimmed.ts
printf '%s\n' z >'src/odd name.ts'
printf '%s\n' n1 n2 >src/new.ts
printf '%s\n' t >src/kept.test.ts
printf '%s\n' i >src/index.ts
git rm --quiet src/gone.ts
git add . && git commit --quiet -m head
head=$(git rev-parse HEAD)

# Line 2 runs; 5 and 6 do not; 7 is not a line that runs (no DA); 9 does not.
# In new.ts, line 1 does not run and line 2 does.
cat >lcov.info <<'EOF'
TN:
SF:src/kept.ts
DA:1,3
DA:2,3
DA:5,0
DA:6,0
DA:8,1
DA:9,0
DA:10,0
end_of_record
TN:
SF:src/trimmed.ts
DA:1,0
DA:2,0
end_of_record
TN:
SF:src/odd name.ts
DA:1,0
end_of_record
TN:
SF:src/new.ts
DA:1,0
DA:2,4
end_of_record
TN:
SF:src/gone.ts
DA:1,0
end_of_record
EOF

failures=0
expect() {
  if ! grep -qxF -- "$1" <<<"$output"; then
    echo "expected the line: $1"
    failures=$((failures + 1))
  fi
}
reject() {
  if grep -qF -- "$1" <<<"$output"; then
    echo "did not expect: $1"
    failures=$((failures + 1))
  fi
}

summary_file=$work/summary.md
output=$(
  GITHUB_STEP_SUMMARY=$summary_file GITHUB_SERVER_URL=https://github.example \
    GITHUB_REPOSITORY=o/r UNTESTED_LCOV=lcov.info "$script" "$base" "$head"
)

expect '::notice file=src/kept.ts,line=5,endLine=6,title=No unit test runs this::Added or changed in this pull request, and no unit test runs it.'
expect '::notice file=src/kept.ts,line=9,endLine=10,title=No unit test runs this::Added or changed in this pull request, and no unit test runs it.'
expect '::notice file=src/new.ts,line=1,endLine=1,title=No unit test runs this::Added or changed in this pull request, and no unit test runs it.'
expect 'No unit test runs 5 of the 7 lines of `src/` that this pull request adds or changes and that can run.'
expect "| \`src/kept.ts\` | [5–6](https://github.example/o/r/blob/$head/src/kept.ts#L5-L6), [9–10](https://github.example/o/r/blob/$head/src/kept.ts#L9-L10) |"
expect "| \`src/new.ts\` | [1](https://github.example/o/r/blob/$head/src/new.ts#L1) |"
expect 'Not measured, so not checked: `src/index.ts`.'
reject 'kept.test.ts'
reject 'gone.ts'
reject 'line=2,'
reject 'line=7,'
reject 'trimmed.ts'
reject 'odd name'
expect '1 changed file(s) with an unusual name not checked.'

if ! grep -qF 'No unit test runs 5 of the 7 lines' "$summary_file"; then
  echo "expected the list in \$GITHUB_STEP_SUMMARY"
  failures=$((failures + 1))
fi
if grep -qF '::notice' "$summary_file"; then
  echo "did not expect annotations in \$GITHUB_STEP_SUMMARY"
  failures=$((failures + 1))
fi

# Nothing untested.
sed 's/^DA:\([0-9]*\),0$/DA:\1,1/' lcov.info >all.info
mv all.info lcov.info
output=$(UNTESTED_LCOV=lcov.info "$script" "$base" "$head")
expect 'A unit test runs every one of the 7 lines of `src/` that this pull request adds or changes and that can run.'
reject '::notice'

# More ranges than a step shows annotations for.
seq 1 40 >src/many.ts
git add . && git commit --quiet -m many
{
  echo 'SF:src/many.ts'
  for n in $(seq 1 2 40); do echo "DA:$n,0"; done
  echo 'end_of_record'
} >>lcov.info
output=$(UNTESTED_LCOV=lcov.info "$script" "$base" HEAD)
if [ "$(grep -c '^::notice ' <<<"$output")" -ne 10 ]; then
  echo "expected 10 annotations"
  failures=$((failures + 1))
fi
expect 'The first 10 of these 20 ranges are annotated on the diff; this list has them all.'

# No report, or an empty one.
: >empty.info
for report in missing.info empty.info; do
  if UNTESTED_LCOV=$report "$script" "$base" "$head" >/dev/null 2>&1; then
    echo "expected a failure with $report"
    failures=$((failures + 1))
  fi
done

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "All checks passed."
