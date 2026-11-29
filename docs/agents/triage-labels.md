# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to this repo's tracker, where a role's label is a ticket's `Status:` value ([issue-tracker.md](issue-tracker.md) lists the values).

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | none                 | Maintainer needs to evaluate this ticket |
| `needs-info`               | none                 | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | none                 | Requires human implementation            |
| `wontfix`                  | none                 | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table. A ticket enters this tracker already approved by André, through `to-tickets` or as a brought ticket, so four roles have no label here: when a skill would apply one of them, ask André what the ticket needs.
