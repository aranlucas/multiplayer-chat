# Entering a room

Someone starts a thread and shares its link. Whoever opens the link joins the same room as a person of their own. An unknown link never makes a room.

## Sub-features

- Start a thread from the landing page
- Join by link; two people with the same name stay two people
- Unknown room, and the published demo room
- A page from another site cannot start a thread

## How to get to it (user POV)

Open the site, choose **Start a thread**, and send the address to a colleague.

## Driving it with playwright-cli

Preconditions: Doctor passed.

Alice starts a room. Two people called Bob join it. All three see three participants.

```sh
start_room alice Alice; join_room bob Bob; join_room carol Bob
for who in alice bob carol; do becomes "$who sees" "Alice, Bob, Bob" people $who; done
act alice screenshot --filename=room-desktop.png
```

Open a room that does not exist, then the demo. The API must agree that the first one was not made.

```sh
arrive alice "$URL/r/nope"; becomes "unknown room" "This room does not exist" texts alice '.handoff-error strong'
equal "unknown room in the API" "$(checked_http -s -m 10 -w ' %{http_code}' "$URL/api/rooms/nope/snapshot")" '{"error":"Room not found"} 404'
arrive alice "$URL/r/reconnect-loop"; becomes "demo" "Merged · r7" texts alice '#pr-status'
```

Try to start a room from another site.

```sh
equal "another site" "$(checked_http -s -m 10 -o /dev/null -w '%{http_code}' -X POST -H 'Origin: https://example.com' "$URL/api/rooms")" 403
```

## Gotchas

- `?name=` sets the name. Without it, each browser gets a made-up one.
- Everyone may manage the room here: the simulation gives guests that role.
