# Hotel Autopilot

Runs a small hotel (20 rooms, 2 cleaners, 1 repair person) for a day by itself through the hotel's HTTP API, with a live dashboard.

## Result

**97 of 100** on the one final run against the real hotel system: full points for rooms, guest requests, cleaning and the notice, 17.4 of 20 for messages and repairs.

Two things were fixed *after* that run. A second fault reported while the repair person was already in the room did not get its own repair (one was sent by hand, too late), and a reply whose confirmation got lost was shown as not sent. Both now have a test.

Built with Claude Code as a coding assistant. While it runs, the program works by itself: Claude only reads text and words the replies, and plain code makes the decisions.

## Run

```
npm install
npm start          # http://localhost:3000, use this for a real hotel day
npm run dev        # the same, restarts and reloads the page when a file changes
npm test
```

Needs Node.js 20.12 or newer. Guest text is read by Claude, through the Claude Code login on the computer or `ANTHROPIC_API_KEY`. Without either, plain keyword rules take over.

- **Test mode** plays an invented day in 4, 12 or 30 minutes. No key needed, and nothing reaches the real hotel.
- Test mode has a normal day, a hard day and a full hotel day (one guest cannot get a room, so 100 points are impossible there). The last two bring a fire, a locked-in guest, a leak and a complaint at the same time.
- **Your own tests** (test mode only): add a guest message, a notice, a booking, a cancellation or an early departure while the day runs, now or for a later hotel time, and see what the program did about it. Choose *Only my own tests* for a day where nothing else happens.
- **`TEST_MODE` in `.env`** (copy `.env.example`): `true` shows test mode next to live mode. `false` is production: only the real hotel, and the invented hotel, the test tools and the score are not loaded at all. Restart after changing it.
- **Staff phone** opens a window with the texts for the cleaners, repair person, reception and manager. Cleaning and repair jobs really go out through the hotel; the others are only shown there.
- **Guest phone** opens a window with the texts each guest gets: replies, the room number, a room change. Replies really go out through the hotel. The hotel has no call for the other texts, so they are only shown there.
- **Live mode** asks for the hotel key. It is kept in memory only.

Do not use `npm run dev` during a live day: saving a file restarts the program, and it forgets the key.

## How it works

1. Every second it reads new events and the state of all rooms. Events may repeat, arrive late or in the wrong order, and the booking report can be an hour old, so events are applied on top of the report in the right order.
2. Claude turns comments, messages and the notice into structured data. It never acts by itself.
3. A planner matches all of today's guests to rooms at once (Hungarian algorithm), so an early guest does not take the only room a later guest could use.
4. Plain code assigns rooms, sends cleaners and the repair person by deadline, and answers messages. Code also decides on escalation and replaces any reply that seems to promise money.
5. Guests are only moved when a notice requires it. Someone who dislikes the room stays while reception talks to them, and unproven claims go to the manager.
6. A pop-up asks a person only when the program cannot decide. The rest carries on meanwhile.

| File | Job |
|---|---|
| `src/hotel.js` | Main loop and decisions |
| `src/planner.js` | Room planning |
| `src/ai.js`, `src/prompts.js` | Reading text with Claude |
| `src/rules.js` | Fallback rules and reply checks |
| `src/triage.js`, `src/contacts.js` | What to handle first and who to reach, by day and by night |
| `src/env.js` | Settings from `.env` |
| `src/score.js` | Test days only: our own estimate of the score, with what went right and wrong |
| `src/api.js` | API client: rate limit, retries, pages |
| `src/runner.js`, `src/server.js`, `public/` | Dashboard (Bootstrap) |
| `src/fake-hotel.js`, `src/test-day.js` | Test mode |

## When the network is bad

- All calls share one queue, at most about 4 a second (the hotel allows 5). Failed calls are tried again.
- Events are read from the last one received, so nothing that happened during an outage is lost.
- A cleaner or the repair person is never sent twice because an answer got lost: the program checks the real state first.
- Without the AI, keyword rules answer the guests, and a person is asked to handle the notice.
- The dashboard shows whether the hotel connection is good, slow or lost.
