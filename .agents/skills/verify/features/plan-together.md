# Planning together

The room agrees on a brief before the agent works. Someone writes it, asks for a review, and another approves it. An edit after the approval needs a new review.

## Sub-features

- Write the brief; others see it without a reload
- Ask for a review, approve it
- An edit takes the approval away
- Record a decision while someone else is typing

## How to get to it (user POV)

In a room, the panel on the right: the pencil next to **Implementation brief**, then **Start review**.

## Driving it with playwright-cli

Preconditions: Doctor passed.

Alice writes the brief and asks for a review. Bob approves it.

```sh
start_room alice Alice; join_room bob Bob
press_button alice 'Edit implementation brief'; write_in alice 'Objective' 'Keep drafts across reconnects'; press_button alice 'Save brief'
becomes "Bob reads the brief" "Keep drafts across reconnects" texts bob '.brief-objective'
press_button alice 'Start review'; becomes "Bob is asked" "IN REVIEW" texts bob '.review-status'
press_button bob 'Approve'; becomes "Alice sees" "APPROVED" texts alice '.review-status'
```

Alice changes the brief. The approval was for the old text, so it must be gone for both.

```sh
press_button alice 'Edit implementation brief'; write_in alice 'Objective' 'Keep drafts for a week'; press_button alice 'Save brief'
becomes "Bob reads the new brief" "Keep drafts for a week" texts bob '.brief-objective'
for who in alice bob; do becomes "$who sees the review" "DRAFT" texts $who '.review-status'; done
```

Bob types a prompt while Alice records a decision. Bob gets the decision and keeps his text.

```sh
write_in bob 'Ask or steer the agent' 'Bob is still typing'
press_button alice 'Record'; act alice fill "locator('.decision-form textarea').first()" 'Store drafts per person'; press_button alice 'Record decision'
becomes "Bob reads the decision" "Store drafts per person" texts bob '.decision-card p'
becomes "Bob's text" "Bob is still typing" draft_of bob
stayed_quiet alice; stayed_quiet bob
```

## Gotchas

- `.review-status` is in capitals on the page. The phone shows the same panel in its **Brief** tab.
