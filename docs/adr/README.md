# Architecture decision records

A decision record captures one significant decision: the situation, the
options, what was chosen, and what follows from it. README.md says what the
package does; decision records say why the project works the way it does.

Write one when a choice is expensive to reverse or would surprise a future
reader, for example a choice between designs, a dependency that shapes the
library, or a rule for how changes get in.

- Copy [`TEMPLATE.md`](TEMPLATE.md) to `NNNN-short-title.md`, using the next
  free number.
- A record is proposed in a pull request with the status `proposed`, which
  is set to `accepted` in that pull request just before it is merged.
- A record is not edited after it is accepted, except for its status. To
  change a decision, write a new record and mark the old one as superseded.

| Status               | Meaning                                              |
| -------------------- | ---------------------------------------------------- |
| `proposed`           | Under discussion.                                    |
| `accepted`           | Decided. Merging the pull request is the acceptance. |
| `superseded by NNNN` | Replaced by a later record.                          |
