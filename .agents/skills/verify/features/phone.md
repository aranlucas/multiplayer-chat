# Phone

Below 900 px the side panels become tabs: **Transcript**, **Brief**, **People** and **Queue**.

## Sub-features

- Each tab shows its part of the room
- The text box stays, with its draft
- Nothing scrolls sideways; avatars look right

## How to get to it (user POV)

Open the room's link on a phone.

## Driving it with playwright-cli

Preconditions: Doctor passed.

Fill a room, then look at it at phone size.

```sh
start_room alice Alice; join_room bob Bob; act alice resize 390 844
press_button bob 'Queue next'; send_prompt bob 'Then write a test'; becomes "transcript" "Then write a test" texts alice '.transcript .event-prompt p'
write_in alice 'Ask or steer the agent' 'Typed on a phone'; act alice screenshot --filename=phone-transcript.png
```

Open the other tabs. The text must stay in the box.

```sh
fits() { equal "$1 scrolls sideways by" "$(read_page alice '() => document.documentElement.scrollWidth - innerWidth')" 0; }
fits Transcript; for tab in Brief People Queue; do press_button alice "$tab"; fits "$tab"; act alice screenshot --filename="phone-$tab.png"; done
press_button alice People; becomes "people" "A Alice Maintainer Online / B Bob Maintainer Online" read_page alice '() => [...document.querySelectorAll(".mobile-person")].map(e => e.innerText.replace(/\s+/g, " ").trim()).sort().join(" / ")'
equal "initials off centre" "$(read_page alice '() => [...document.querySelectorAll(".mobile-person .avatar")].filter(a => { const r = document.createRange(); r.selectNodeContents(a); const t = r.getBoundingClientRect(), c = a.getBoundingClientRect(); return Math.abs(t.x + t.width / 2 - c.x - c.width / 2) > 1 || Math.abs(t.y + t.height / 2 - c.y - c.height / 2) > 1; }).length')" 0
becomes "text in the box" "Typed on a phone" draft_of alice
```

The landing page must fit too.

```sh
act alice goto "$URL/"; becomes "landing page" "Start a thread" read_page alice '() => [...document.querySelectorAll("button")].map(b => b.innerText.trim()).find(t => t.startsWith("Start a"))'; fits "Landing page"; act alice screenshot --filename=phone-landing.png --full-page
```

## Gotchas

- `press_button` finds a tab by the start of its name: the name includes a count, such as `People 2`.
