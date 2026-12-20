# RSConclave - Multi-Model Workflows for Local LLMs

> Send one prompt to several models and have another consolidate the answers. Or seat two
> models at a roundtable and let them argue it out, turn by turn. A self-hosted web UI for
> local LLMs - nothing to install but Node, no build step, no telemetry.

RSConclave runs as a container next to your inference box rather than as an app on one
machine, so the same sessions, personas and history are there from your desktop or your phone.

Personas, presets and multi-model orchestration are all first-class, and all free.

**Scope, so nothing here surprises you.** It is built around one session running at a time,
with one model at a time on each GPU. A council whose members sit on several boxes keeps them
all working, but you choose which box each member runs on: if you want a router spreading load
across many hosts and models, this is deliberately not that app. Accounts exist so a household
or a few friends can each keep their own sessions and personas private, not so they can all
generate at once - a second person sees "box busy" and queues behind the first. It also assumes
a trusted network: the authentication is real, but this belongs on a LAN or behind a VPN, not
on the open internet ([details](#security-and-data-retention)).

**[Click around the live demo](https://rootswitch.github.io/rsconclave-demo/)** before
installing anything - the real frontend answered by captured fixtures, with the roundtable
below already in progress. Nothing runs behind it, so nothing generates; everything else works.

![A five-seat RSConclave roundtable](docs/img/roundtable.png)

*Five seats, five models, one conversation: Pac-Man and the ghosts of the Maze Patrol
negotiate a settlement. Every seat is its own model plus persona, and the gate bar under the
transcript decides who speaks next - Step for one turn, Auto xN to let them run.*

Node runs the TypeScript server directly via type stripping and the frontend is vanilla
HTML/JS/CSS - nothing to compile, nothing to install. One folder in the repo was not written for
it: a copy of Mozilla's [PDF.js](public/vendor/pdfjs/README.md), which your browser loads only if
you attach a PDF.

## At a glance

- **Chat** - a plain 1:1 conversation with one model.
- **Council of Elders** - one prompt to several models, then a *consolidator* model
  synthesizes their labeled answers. Add a ballot and the votes are tallied above the prose.
- **Roundtable** - two or more seats take turns in one shared conversation, gated by you.
  A seat can be a model, or it can be you.
- **Pipeline** - chain stages, each stage's template receiving the previous stage's output.

In a chat or a council you can attach **images** for models that can see them, or pages of a
**PDF** - paste, drop, or pick. See [Images](#images).

What carries across all four: **personas** are written once and layered onto any seat, models
are **discovered from the endpoint** rather than typed, any session **forks** from any message,
and every transcript **exports** as markdown, with or without the models' reasoning and the
prompt - or opens in a **print view**: the whole session as
one document in your theme, to print or save as PDF, with the prompt, the reasoning or any single
answer left out. It prints without the browser's header and footer, so the server's address stays
off the page (in Firefox, while the print dialog's Margins setting is Default).

## The four modes in detail

- **Chat** - a plain 1:1 conversation with one model, using the same discovery, per-seat
  `num_ctx`, context metering and streaming as everything else. Enter sends, Shift+Enter
  newlines, Regenerate re-rolls the last reply. **Summarise** runs a model over the whole
  conversation, and the summary can be saved to a persona as a **memory** it carries into
  later conversations - see [Persona memory](#persona-memory).
- **Council of Elders** - send one prompt to several models, then a designated
  *consolidator* model reviews all labeled responses and synthesizes a final answer.
  Re-run individual members or just the consolidation (with an edited template) at any time.
  Members on different boxes answer at the same time, so a run takes as long as the busiest box
  rather than all of them added up. Each box still works through its own members one at a time,
  in order, and the consolidator waits for every answer. Put one large model on the fast card
  and a few medium ones on the other, and neither waits for the other.
  **Skip** abandons a member that is crawling and moves that box to its next one, keeping the
  answers already collected - Cancel, which ends the whole run on every box, used to be the only
  way out.
  The prompt box estimates its own size as you type, and any seat too small for it is marked -
  amber when a bigger `num_ctx` on that row would fix it, red when the prompt is past what the
  model was trained for. **Fit this prompt** raises every checked seat at once, capped at each
  model's trained maximum. See [Right-sizing before you send](#right-sizing-before-you-send).
  Each member can wear a **persona**, though the default is the bare prompt with nothing added,
  which is what keeps answers comparable. The same model can sit on the council more than once
  (the + on a model row) at a different temperature or under a different persona - so two
  standing instructions can be put against each other on one question and judged by the
  consolidator. After the synthesis, ask a **follow-up round**:
  every member answers the new question with its own previous answer as context - or, when it
  is one answer you want to take up, **fork to chat** on that card opens a chat with that member
  alone, holding the prompt and its answer exactly as it saw them, so your next message is a
  reply to that answer and nothing else. Give it a
  **ballot** (a list of options) and every member is asked to finish with one of them, tallied
  above the responses - the prose still happens, because "four of five said yes" and the
  reasons they gave are useful for different things. **Hide model names** has the consolidator
  read "Response A", "Response B" instead of which model wrote each answer, so it cannot favor its
  own family or a bigger name. The cards and exports show you the letter beside the model, and
  the same box on the re-run panel lets you consolidate one set of answers both ways.
- **Roundtable** - 2+ participants (each = model + persona + role overlay) take turns in one
  shared conversation, human-gated: Step, Auto xN, Pause, Reroll, inject as Narrator/User, Stop.
  Good for debate-with-a-verdict, adversarial code review, pre-mortems, rehearsing a hard
  conversation, interview practice, and tabletop sessions. A participant can also be
  **you** (pick the human seat instead of an endpoint) - the gate bar gives you a speak box on
  your turn. Any conversation can be **judged/consolidated**: run a model over the whole
  transcript with a verdict template ("Judge / consolidate this conversation" in the header).
  Debate-with-judge = 2 participants + Auto xN + Run judge.
  Each seat is told the other seats' names, and an unnamed seat goes by its model's. **Hide model
  names** calls those "Seat 1", "Seat 2" instead, so a small model does not defer to a larger
  relative. It cannot stop a model from saying what it is in its own words.
- **Pipeline** - chain stages where each stage's prompt template receives the previous
  stage's output as `{{INPUT}}`: draft to critique to rewrite, translate to verify, and so on.
  "Re-run from here" regenerates any stage and everything after it.

Everything else: **fork** any session from any message, so an interesting wrong turn can be
branched instead of rerolled away; **tags** with filter chips in the sidebar; **import** a
session someone exported; **continue** a reply that stopped on its token budget, extended in
place rather than as a second bubble; `<think>` reasoning blocks (deepseek-r1 style) are
collapsed in the UI and stripped from all downstream context; the sidebar shows what's loaded
on each box (VRAM) via `/api/ps`; sessions can be renamed; every response has a copy button
and tok/s stats, estimated live while it streams, with the count estimated (marked `~`) for a
turn cut short by Skip or Cancel, which the server never counts; with several endpoints
configured, each response names the one it ran on; Enter steps the roundtable when the gate is open; council/roundtable/pipeline
setups can be saved as named presets. The sidebar is draggable, and its width is remembered.

## Try it without a GPU

You do not need an inference box to decide whether you want this. A fake Ollama ships with the
repo, so you can clone it and click through all four modes on a laptop.

```bash
npm run mock     # fake Ollama on 127.0.0.1:11435, six models, streams at ~30 tok/s
```

Then in a second terminal:

```bash
npm start        # http://127.0.0.1:7777
```

Open it, create an account on the setup page, then **Settings** and add an endpoint with base
URL `http://127.0.0.1:11435` and kind `ollama`. Press **Test** and six models appear. Build a
roundtable or a council from them.

The fake models are deliberately awkward in useful ways: one advertises a 2048-token window so
the context meter turns red on you, and one streams a separate reasoning field so you can watch
the `<think>` folding work. Two accept images and answer with what reached them; the rest refuse
one, as a text-only model does. Cancel mid-stream is honoured too.

## Screens

Every screenshot is a different palette, because the theme is a per-browser choice and the
whole UI moves with it.

All four are regenerated by `./tools/screenshots/run.sh`, which starts a scripted inference
server, builds the demo sessions through the real API, and captures them from headless Chrome.
So they are genuine app output, and refreshing them after a layout change costs one command
rather than an afternoon. Your own data is untouched: the server runs against a throwaway
`mktemp` directory.

**Council of Elders** - one prompt out to four models, then a consolidator reads all four
labeled answers and rules on them. Ballot mode is on here, so the tally sits above the
prose; note that the consolidation disagrees with the dissenter on *grounds*, not just on the
verdict. Theme: Parchment.

![The council view, four models and a consolidation](docs/img/council.png)

**Pipeline** - each stage's template receives the previous stage's output as `{{INPUT}}`.
Here: strip the heat out of a Friday-afternoon Slack message, rewrite it kindly, then cut it
to one line. "Re-run from here" regenerates any stage and everything downstream of it.
Theme: Blueprint.

![The pipeline view, three chained stages](docs/img/pipeline.png)

**Chat** - one model, one conversation, with the system prompt folded away in the header
until you want it. This one is a rubber duck that is forbidden from answering. Theme: Amber.

![The chat view with a folded system prompt](docs/img/chat.png)

### Look

RSConclave wears the **Canvas Suite** design language: fifteen `--se-*` custom properties on
`:root`, every component coloured through them, flat and bordered with no shadows, and a dense
14/13/12/11px type scale. `public/themes.js` carries all 30 palettes and the picker in the top
bar - the choice persists in `localStorage` and is applied before first paint. Adding a colour
means adding it to the fifteen, not to a component.

Everything you read and type in a session - messages, council and pipeline cards, the
summarise fold, the input box, the setup forms - shares one centered column, 900px at most, so
a reply and the box you answer it in line up and a line of text stays readable on a wide
monitor. **Wide**, beside the theme picker, lifts the column so everything uses the whole
window; like the theme, it is remembered per browser. Settings is always full width.

## Context windows

This is the setting most worth understanding, because getting it wrong is silent.

Ollama's default context is small (4096 unless a Modelfile says otherwise), and when a prompt
exceeds the window it is **truncated from the front** - which is where the system prompt lives.
The symptom is a model that gradually stops following its persona in a long conversation, with
nothing in any log to explain it.

So RSConclave surfaces it. Every model picker shows the model's real window via Ollama's
`/api/show`: `ctx 4k (default) / 128k max` means the model is trained for 128k but running at
the 4k server default. The status-strip meter measures each turn's actual prompt against the
*current speaker's* window, turns red past 90%, and warns explicitly past 100%. While the reply
streams it counts that too, reasoning included (`~13k of 32k ctx (41%) · reply ~4.1k`), so a
model thinking its way towards the end of its window is visible before it gets there, and worth
a Skip or Cancel then rather than after. Fix a too-small
window by setting `num_ctx` per participant or member (next to the temperature field), in the
Modelfile, or with `OLLAMA_CONTEXT_LENGTH` on the server. Bigger windows cost VRAM.

### Right-sizing before you send

The meter above measures a turn that has already been sent, which answers the question one turn
too late: paste a document into an 85%-full conversation and it reports 140% afterwards, once
the oldest turns are already gone. So every place a large paste meets a model window says
something first.

**Council** reports the prompt's size ("about 21k tokens") and marks every seat that cannot take
it. **Chat** marks its first message against the model picked for it, and its compose box
projects the next turn (`next turn: about 21k of 4k ctx (528%)`) while you type - quiet for an
ordinary message. **Roundtable** marks each seat against its *standing cost*: the framing, the
persona, that persona's memories, the seat overlay and the scenario, all of which are sent on
every turn before any conversation exists.

The two markers have two different remedies, which is why they are not one:

| marker | meaning | fix |
|---|---|---|
| amber `needs ~22k` | the seat's window is too small **as set** | raise that row's `num_ctx`, or press Fit this prompt |
| red `over its 8k limit` | past what the model was **trained** for | none - pick a different model |

In a council, **Fit this prompt** raises every checked seat to a window that clears the estimate, capped at
each model's trained maximum, and names the seats it could not help. It only ever raises: a
seat already big enough is left alone, because its number may have been measured with
`measure-ctx.sh` and replacing that with a computed one would throw the measurement away.

Two honest limits. The estimate is four characters per token and runs **low** on markdown,
code and JSON - the text most worth checking - so treat every figure as a floor; the markers
add room for a reply on top, but a reasoning model that spends its budget inside `<think>`
wants more. And the consolidator is marked on a *projection*, because its real input is the
prompt plus every answer and the answers do not exist yet; the hover states the per-reply
assumption it is built on. It is the seat most likely to overflow, so it is worth checking
even though its number is the softest.

Raising a seat past its Modelfile default is also where it can stop being GPU-resident, which
the amber hover says. That is the same trade the next section measures.

How much VRAM is not something a table can tell you: attention geometry matters as much as
parameter count, so sliding-window and hybrid-Mamba models cost almost nothing per token while
dense grouped-query models cost a lot, and two models of nearly identical size can differ more
than tenfold. Measure your own instead:

```bash
./tools/measure-ctx.sh qwen3-coder:30b
```

It loads the model at two context sizes, reads the real footprint from `/api/ps`, and reports
bytes per token plus the largest window that stays fully GPU-resident. The budget is what is
**free** on the card, not what is printed on the box - in a council a model stays resident for
its keep-alive after its turn, so the next one to load finds less room, and a `num_ctx` that is
safe standalone can spill to system RAM when it runs third in line. Pass `--assume-empty` to
size for an idle card. Add `--apply` and it bakes the number in for you - a rebuild over the
same blobs, no re-download, and every client of that daemon gets the new default, not just
RSConclave:

```bash
./tools/measure-ctx.sh qwen3-coder:30b --vram 24 --apply
```

The same measurement runs in the app with no terminal: Settings, an Ollama endpoint, **Context
sizing**. Give the endpoint its card's size in **VRAM GB** first, because the app reaches the box
over HTTP and cannot see the hardware. It aims 15% below the card - a 24 GB card is sized against
20.4 GB - to leave room for a desktop, a browser, or a second model, and it confirms its answer by
loading the model at it. Then it keeps loading until the model spills, to report the most the card
holds with **no** margin - on a 24 GB 7900XTX that was 1.5 to 2 times the recommendation for dense
models, and the only number on offer for a model whose weights alone overrun the margin. Both are
shown with a button each, so the choice of how much headroom to keep is yours, and both the script
and the app report them. Every model has a box beside it: measuring fills in the recommendation,
and you can type any `num_ctx` there instead - more of the card than the margin allows, or a fixed
window for a model too big to measure at all, such as a 120B that runs mostly on the CPU - and
**Bake** writes it into the model the way `--apply` does. It asks first only when the number is
past what the model was trained for, or past where a measurement saw it spill into system RAM.

Building the inference host from scratch, NVIDIA or AMD, is covered in
[docs/inference-host.md](docs/inference-host.md), and `tools/install-ollama.sh` does the
Ollama half of it in one shot. [tools/README.md](tools/README.md) indexes every script here.

### A roundtable fills its window faster than you would guess

Every seat's turn resends the entire conversation so far, so the prompt grows with each turn
while the answer does not. Measured, two seats, eight turns, answers capped at 120 tokens:

| turn | prompt sent | answer |
|---|---|---|
| 1 | 114 | 107 |
| 4 | 549 | 120 |
| 8 | 1,130 | 120 |

Turn eight sent ten times what turn one sent for the same size answer. Per-turn growth is
linear at about 145 tokens a turn here, so **a seat left at Ollama's 4096 default starts
truncating from the front at around turn 29** - which is exactly the silent failure this
section opens with, arriving in an ordinary-length conversation. By turn 40 each turn is
sending roughly 5,800 tokens. Real turns are longer than the 120-token answers measured here,
so in practice it arrives sooner.

**Keep last N entries** caps it: each turn's prompt becomes a constant instead of a growing
number, and the dropped history is replaced by an explicit moderator note rather than vanishing.
Councils have no such curve - each member is sent your prompt alone, never the other members'
answers, so nothing compounds.

## Reasoning

Every seat - a chat, each council member and the consolidator, each roundtable participant and
pipeline stage - has a **reasoning** box after max out, for models that think before they
answer. **Default** sends nothing and leaves it to the model, which is what every seat did
before the box existed. The box lists only the settings the model actually honours, read from
Ollama's `/api/show`, because a setting that is silently dropped is worse than no setting.

Where Ollama builds the model's prompt itself, it says which settings the model takes, and
that is used as given (Ollama 0.35 and later). Where the prompt comes from the chat template
inside a GGUF file - most Hugging Face imports - the template is read for what it consults:

| the model | offered | measured on one question, on a 3090 |
|---|---|---|
| takes levels (gpt-oss, the unsloth Qwen3.8 GGUF) | low, medium, high - and off where it can stop | gpt-oss:20b spent 110 reasoning tokens at low, 1,729 at high |
| thinks, but only on or off (qwen3.6, Nemotron, Gemma 4) | off, on | qwen3.6:27b gave byte-identical answers at low and high |
| always thinks, no switch (deepseek-r1, flint and LFM2.5 GGUFs) | nothing - the box is hidden | identical reasoning with thinking off and on |
| does not think | nothing - the box is hidden | |

Only the levels a template names are offered: Hy-Memory's knows low and high and turns any other
value, medium included, into no thinking at all. gpt-oss is offered no **off**, because it reasons
whatever it is told. Off is the fast end and can be the wrong one - with thinking off, qwen3.6
got the test sum wrong. Where Ollama states the model's own default, the box's tooltip names it.
The choice is saved with presets and carried into clones and fork to chat.

Ollama endpoints only. An OpenAI-compatible server has no `/api/show` to ask, so its seats show
no box and send nothing.

### When the reasoning loops

A reasoning model sometimes falls into writing the same few lines over and over, and left alone
it carries on until its output cap or its window stops it - on a large window, an hour of the box
spent on nothing, with every later council member waiting. So the server watches each reply's
reasoning and stops it once it is plainly repeating itself. The turn is marked **repeating**, its
text is kept to read and copy, and it is left out of later context the way a cancelled turn is. A
council moves on to the next member as if it had been skipped, and the consolidator is told this
member was stopped; a chat simply waits for your next message.

The measure is compression: every 4,000 characters of reasoning, the last 16,000 are gzipped.
Below 6% of their size stops the reply at once; below 15% stops it once it has stayed there for
32,000 characters. Reasoning that is going somewhere stays around 20% or more, a loop on one
sentence lands near 1%, and the loop that prompted this - "If they say it's due to X, ask for X."
with a new word each line, from a 27B model - near 11%. Replayed against 149 long answers from a
bench of local models that finished on their own, it touches none of them; one dipped to 10.8% for
12,000 characters and went on to a full score, which is what the wait is for.

Only the reasoning is watched, never the answer. An answer can be legitimately repetitive - two
hundred interface stanzas compress better than any loop - and a reply looping in its answer is on
screen where Stop can reach it.

## Images

In Chat and Council, **Attach image or PDF**, paste into the box, or drop a file anywhere on the
page. Up to eight go with one message. In a council, every member is shown the same ones; the
consolidator is not, since its job is to weigh the answers, but it is told there were some.
Roundtable and Pipeline take text only for now.

**The model has to be able to see.** On Ollama that is a property of the model as installed, and
every model picker says **vision** after the ones that can. Many models that can see are published
with the part that does the seeing as a separate `mmproj` file, and one pulled without it is text
only. Ollama refuses the whole request when a text-only model is given an image, so those seats
are marked before you run anything, and the server will not start a run with one in it. A server
that does not say what its models can do is left to answer for itself.

**A PDF becomes images of its pages.** Pick the pages you want, up to the same eight; a one-page
file is simply attached. Your browser draws them, so neither your server nor a model is ever given
the PDF itself, and what a model sees is the page as you see it, with none of the text behind it.
A file that needs a password is refused.

**Give each one a label.** "Before" and "After" on two diagrams are sent with them, so your
message can call them that. Without one, a model knows only the order they came in.

**Tick close-ups for small print.** Models shrink what they are shown, and what becomes too small
to read is not always admitted: shown a 17 x 11 inch network diagram with 8-point labels, Gemma 4
12B gave an address, a port, and a VLAN pair for all 16 switches and had none of the 48 right.
Close-ups send the same image again as four enlarged, overlapping quarters. With them it had 47 of
48. Inkling 2 and Qwen4, which shrink images less, had all 48 either way. Close-ups cost up to
five times the tokens, so they are off until you tick the box. A page of a PDF is redrawn for
each, which keeps it sharp; a photo or a screenshot is cut from the original, and has no more
detail than that.

**Reading is not comparing.** Asked what changed between two such pages, with close-ups of both,
Qwen4 named all three changes and nothing else. Gemma 4 12B answered that there were none. A
before and after is worth a council, or at least a model you have tried on one you know.

**What is sent.** Your browser redraws each image before it leaves the page: at most 4 million
pixels, as a PNG, or as a JPEG for a photo. Vision models shrink what they get to around 2 million
anyway. Redrawing also drops everything that is not the picture, which in a phone photo includes
where and when it was taken. The file's name is shown to you and kept in exports, and is never
sent to a model. If you labeled an image or ticked close-ups, a few lines ahead of your message
say which image is which.

**What it costs.** An image stays in the conversation, so it is sent again on every later turn.
Models charge differently for one: a 1280 x 800 screenshot was 275 tokens on Gemma 4 12B, 643 on
Inkling 2, and 1,002 on Qwen4. The size estimates use the highest of those rules, so they read
high for most models.

**Where it is kept.** Nothing is stored until you send. After that the files sit beside the
session on your server, a fork or a clone gets its own copies, and deleting the session deletes
them. The per-answer zip includes them, **View JSON** carries them, and an import brings them
back. A markdown export only names them.

## Run and host

**RSConclave is its own web server.** There is no separate hosting step - no nginx, no IIS, no
static-site host. `server/main.ts` serves the HTML/CSS/JS *and* the API from one process.

**Opening `public/index.html` from `file://` cannot work**, for three independent reasons:
the page requests `/style.css`, `/app.js` etc. as absolute paths (which resolve to your
filesystem root under `file://`); the UI needs `/api/*` and the `/events` SSE stream, which
are server routes and not files on disk; and the server exists specifically to proxy your
inference calls, since a browser talking to Ollama directly would be blocked by CORS.

### Prerequisites

The complete list:

1. **Node.js** - developed on 24.18. Type stripping runs `.ts` directly and is on by default
   from Node 22.18 / 23.6 onward, which is what `engines` allows.
2. **A browser.**
3. **Network reachability** to whatever endpoint you configure in Settings.

That is all. No npm packages, no build step, no bundler, no database. The repo you cloned is the
whole thing, the copy of PDF.js included. There is a `package.json`, but only to name the project
and hold a few scripts - its `dependencies` are empty, and `npm install` installs nothing.

### Start it

Double-click **`RSConclave.cmd`**, which starts the server minimized and opens the UI. Close
that console window to stop it. Or from a terminal:

```bash
npm start
```

Then open http://127.0.0.1:7777. Dev mode with auto-restart on file changes:

```bash
npm run dev
```

### Configuration

Everything is an environment variable; no source edit is ever needed.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `7777` | Port to listen on. |
| `HOST` | `127.0.0.1` | Bind address. Set `0.0.0.0` to reach it from another machine. |
| `ADMIN_PASSWORD` | none | Creates user `admin` on first boot, before the server listens. Claims the instance so its first visitor cannot. Ignored once any account exists. |
| `RSCONCLAVE_DATA` | `./data` | Where sessions, accounts and config live. |
| `TLS_CERT` | `data/certs/server.crt` | Certificate path. Its presence is what switches the server to HTTPS. |
| `TLS_KEY` | `data/certs/server.key` | Private key path. |

```bash
PORT=8080 HOST=0.0.0.0 npm start
```

PowerShell: `$env:PORT=8080; $env:HOST='0.0.0.0'; npm start`

### Accounts

Every data route requires a signed-in user. The first visitor claims the instance on the setup
page; on a network where someone could beat you to that, pre-claim it with `ADMIN_PASSWORD`.
Each account gets its own sessions, personas and presets under `data/users/<name>/` - one user
can never read another's transcripts, and live token streams are delivered only to the run's
owner. Add or remove accounts in Settings; there are no roles, so the guard rails are "no
deleting yourself" and "no deleting the last user". Passwords are scrypt-hashed, the store
keeps only sha256 of session tokens, and login is rate-limited per source IP. Lost every
password? Delete `data/users.json` and `data/authsessions.json` - transcripts survive,
accounts reset.

One run at a time, across users: while one user's generation is in flight, on any box, others
see "box busy" (never whose run, never what it says) and can start their own the moment it
finishes.

### Getting the code to a box without a git remote

Run `tools/install-hooks.sh` once and every commit refreshes `dist/rsconclave.bundle` - the
entire repo as a single file. Copy it over (scp, USB, whatever reaches the box) and:

```bash
git clone /path/to/rsconclave.bundle rsconclave   # first time
git pull                                          # after overwriting the bundle at that same path
```

Bundles carry only committed history, so `data/` can never ride along.

### Docker

For permanent hosting on a lab server, the repo ships a `Dockerfile` and
`docker-compose.yml`:

```bash
docker compose up -d --build
```

Or let the installer do the whole thing - Docker if missing, a self-signed certificate, an
admin account created before the first visitor can claim the instance, and a health check
that waits for the container to actually answer:

```bash
./tools/install.sh --with-ollama-host
```

It is safe to re-run: existing certificates, override files and the data volume are left
alone. Your per-box settings land in an untracked `docker-compose.override.yml` (it holds
the admin password, so it is gitignored and mode 600), which keeps `git pull` from ever
conflicting with them. `--help` lists the options.

The image is just `node:24-alpine` plus the source - no install step, ~180 MB. Sessions,
personas, presets and endpoint config persist in the `rsconclave-data` named volume, so
rebuilding the image never touches your history. A healthcheck polls `/api/health` (the
one API route that answers without a login, and it reports nothing but liveness).

Back the volume up with:

```bash
docker run --rm -v rsconclave_rsconclave-data:/d -v "$PWD:/out" alpine \
    tar czf /out/rsconclave-backup.tar.gz -C /d .
```

Container-specific notes:

- **Endpoints are resolved from the container**, not your browser. `127.0.0.1` inside the
  container is the container itself - use the inference box's real address (a fresh volume
  starts with no endpoints; add them in Settings on first run).
- **Running the container ON the inference box itself:** use
  `http://host.docker.internal:11434` (the "+ host Ollama" button in Settings pre-fills
  it). The compose file maps that name to the host's gateway even on Linux, where Docker
  does not provide it by default. The host's Ollama must listen beyond localhost
  (`OLLAMA_HOST=0.0.0.0`) - container traffic arrives on the docker bridge, not loopback,
  so a `127.0.0.1`-bound Ollama resolves and still refuses.
- **The compose project name is pinned** (`name: rsconclave`), so the data volume is always
  `rsconclave_rsconclave-data` no matter what you called the checkout folder. Without that
  pin, renaming the directory silently attaches a fresh empty volume and your history appears
  to have vanished.
- The container binds `0.0.0.0` internally (required for port publishing). The login page
  is what the network reaches; set `ADMIN_PASSWORD` in the compose environment so the
  instance is claimed before its first visitor rather than by them.
- SSE streaming sends `X-Accel-Buffering: no`, so live token streams survive nginx-style
  proxies without extra configuration.
- `init: true` puts an init at PID 1 so orphaned processes get reaped. Node does not reap
  children it did not spawn, and the healthcheck's HTTPS probe leaves one behind each time.
  Do not remove it: the zombies accrue against the host uid's process limit until that user
  cannot fork, and the symptom (SSH refusing to start a shell) looks nothing like this app.

### HTTPS

The server speaks plain HTTP until a certificate exists, then HTTPS on the same port. There
is no second port and no flag to set.

```bash
./tools/gen-cert.sh 192.168.1.50 lab.lan
```

That writes `data/certs/server.crt` and `server.key`, which `docker-compose.yml` mounts
read-only into the container. Restart afterwards (`docker compose restart`) and the startup
line will say `https://` and name the certificate it loaded.

To use your own certificate instead, drop the PEM pair at those same two paths, or point
`TLS_CERT` and `TLS_KEY` somewhere else. A certificate that exists but cannot be read logs
the ownership fix and stays on HTTP rather than crashlooping - the container runs as uid
1000, so `chown -R 1000:1000 data/certs` is the usual answer.

Browsers warn once per browser about a self-signed certificate. A public CA will not issue
for a single-label name, so a warning-free certificate needs a subdomain you control that
resolves to this host, issued via a DNS challenge.

### Keeping it running

It is a plain foreground process, so any of the usual approaches work: leave the console
window open, run it as a Scheduled Task at logon, or wrap it with a service manager such as
NSSM. There is no daemon mode built in, deliberately - a tool that holds your prompts should
be one you can see running and stop by closing a window.

## Configure endpoints and personas

Settings, then add an endpoint:

- **kind `ollama`** - native API (`/api/tags`, `/api/chat`), richer stats. Base URL like
  `http://10.0.0.5:11434` (no `/v1` suffix).
- **kind `openai-compat`** - `/v1/models`, `/v1/chat/completions` (llama.cpp server, etc.)

The **Test** button runs live model discovery and doubles as a connectivity check. Models are
always discovered from the endpoint - never typed by hand. Long model ids can be given a
friendlier display name per endpoint; the real id still goes into every API call, session
record and export, so renaming never invalidates history.

Personas (reusable base system prompts) are also managed in Settings, and six examples ship
with a fresh account. In a roundtable, each participant's system prompt is layered: framing
preamble, then persona, then the persona's memory, then role overlay, then scenario.

### Persona memory

A persona can carry **memories**: short summaries of earlier conversations, written by a model
and attached by you. Nothing is remembered automatically.

1. In a chat, open **Summarise this conversation** and run it. The summariser is handed the
   transcript and whatever the persona already remembers, and asked to write only what is new.
   Its output lands in the chat as a summary you read first.
2. Press **Remember** on the summary and pick the persona, then **Append** or **Erase &
   replace**. Any consolidation can be saved this way - a council's synthesis and a roundtable
   verdict too, not only chat summaries.
3. Start a new chat, or seat a roundtable participant, with that persona. The memories go in
   after the persona's own prompt, framed as things it remembers rather than as instructions,
   and the **System prompt** fold on the session shows exactly what was sent.

Settings lists every memory a persona holds with the date, the model that wrote it and the
conversation it came from; each is editable and deletable, and the block says roughly how many
tokens the memories add to every turn. When the list grows past what your smallest model's
window can carry, **Compact** runs a model over the memories and opens the result as its own
session - save it with "Erase & replace" and the list becomes one entry. Summaries of summaries
lose resolution, which is why compaction is a button you press after reading the result, not a
policy. The original conversations are untouched throughout; a memory is only ever a copy.

#### Teaching a persona from documents

Distilling reference material is a different job from summarising a conversation, so the
summarise fold picks between them. **Conversation** reads `{{TRANSCRIPT}}` and writes about the
exchange. **Reference material** reads `{{SOURCE}}` - your messages only, with every model reply
left out - and writes about the subject. That distinction matters more than it sounds: paste a
design document into a chat, let the model reply with a few clarifying questions, and a
conversation-shaped summary records the questions as though they were facts about your project.
Editing either template saves it, so a prompt tuned for your own documents is written once.

For material with no conversation at all, use a **one-stage pipeline**: the document is the
input, your distillation prompt is the stage template, and the output carries a **Remember**
button like any summary. Pipeline setups save as named presets, so "distil an app write-up"
becomes a tool you reuse. Only a pipeline's *final* stage can be saved - an intermediate output
is working material.

One memory per document, rather than one chat covering everything: each entry then carries the
document it came from, and a fact that turns out to be wrong can be deleted on its own.

#### The document library

For material you want verbatim rather than distilled, **Documents** in Settings holds named
reference texts - paste one in or load it from a file - and a **Reference material** fold in the
chat and council setup forms attaches them to a conversation. Attached documents ride every turn
as a fenced block, with their token cost shown at the moment of choosing, counted by the fit
markers, and structurally invisible to the summariser (config, not transcript). In a council,
every member receives the same material and the consolidator receives none. The pipeline input
box gets insert buttons for the library, which is the clean route from a document to a persona
memory. The library is deliberately dumb: verbatim text under a name, attach and detach, nothing
else - memory is what you distil, documents are what you keep whole.

#### Presets, forks, and what the app refuses to remember

Building a memory means the same persona, the same model and the same summariser over and over.
A chat **preset** saves that combination under a name - the same presets the other three modes
have always had, which chat was missing. Picking one fills the form in one go, and the
summariser is learned from use, so the one you ran last time is the one offered next. A
conversation wearing a persona that remembers is marked in the sidebar with the persona's name -
what is said in one outlives it, so it is worth knowing before you open or delete it.

**Duplicate** on a persona forks it with its memories intact, for running one remembered history
forward under two models and comparing where they diverge. The copies get fresh ids, so pruning
one fork leaves the other alone.

Two things the app will not remember for you. A summary saying there was nothing worth keeping
is refused - it is an answer to the question, not a memory, and stored it becomes an example the
next summariser copies. And a summary that is near-identical to an existing memory is refused
with the percentage and date it matches, offering *Save anyway*: that pattern almost always
means the summariser echoed the reference block instead of reading the conversation.

The model matters more here than anywhere else in the app. A summariser has to follow structured
rules, ignore a fenced block and write plain facts, which is an instruction-following job rather
than a coding or reasoning one - a code model will faithfully record your architecture decisions
and skip everything else you talked about.

The summariser never sees the persona's prompt or its memory inside the transcript - neither is
a transcript entry - so it cannot fold the memory back into itself. It is shown the memory only
as a separate reference, for the "write only what is new" instruction.

## Data

Everything persists as JSON under `data/`:

- `config.json` - endpoints
- `users.json`, `authsessions.json` - accounts and hashed session tokens
- `users/<name>/personas.json`, `users/<name>/presets.json`
- `users/<name>/sessions/<id>.json` - one file per session, written after every completed
  turn (atomic writes, so a server restart loses nothing)
- `users/<name>/images/<session id>/` - the images attached in that session, one file each

Sessions export as markdown from the UI (`/api/sessions/<id>/export.md`).

## Security and data retention

**Where your prompts live.** On disk, as plaintext JSON under `data/` - nowhere else. Session
files hold every prompt and response verbatim, written after each completed turn. Images you
attach are ordinary PNG and JPEG files beside them. Deleting a session in the UI deletes that file
and its images, and the app tells your browser not to cache them.

**localStorage holds four display choices and nothing else:** `rsconclave.theme`, the name of
your chosen palette; `rsconclave.hideThinking`, whether reasoning is folded away;
`rsconclave.sidebarWidth`, where you dragged the sidebar's edge; and `rsconclave.wide`, present
only while wide mode is on. No prompts, no transcripts, no identifiers.

**What is logged:** nothing. The server writes a couple of lines to stdout at startup and
nothing after that - no access log, no prompt log, no error log to disk. Crashes print to the
console of whatever terminal you started it in and are not persisted.

**What leaves your machine:** only the inference calls, only to the endpoints you configured
in Settings. The server talks to `{baseUrl}/api/chat`, `/api/tags`, `/api/show`, `/api/ps`
(or `/v1/*` for openai-compat) and nothing else. There is no telemetry, no analytics, no
update check, no crash reporting. The frontend loads no fonts, scripts, or styles from any
CDN - every asset is served from `public/`.

**Session titles are generated locally, with no model involved.** `makeTitle()` in
`server/engine.ts` trims whitespace and truncates the prompt. That is the whole algorithm.
Nothing is sent anywhere to summarize or describe a conversation.

### Threat model and known limits

Built for a trusted LAN or a VPN. The authentication is real, but the list below is what it
does and does not cover, so you can judge it yourself.

- Authentication is cookie-based (HttpOnly, SameSite=Lax; Secure when TLS is on) with
  per-user data isolation, but it protects the HTTP surface only: anyone with **filesystem**
  access to `data/` can read every user's transcripts directly. Accounts separate people who
  share the app, not people who share the disk.
- Password hashes use scrypt (N=16384) and constant-time comparison; unknown usernames burn
  a dummy hash so response timing does not reveal which accounts exist.
- Requests from other websites are rejected: `isCrossSite()` in `server/main.ts` refuses any
  request carrying a cross-site `Sec-Fetch-Site` or a foreign `Origin`, and body-carrying
  methods must be `application/json` (which forces a CORS preflight this server never
  answers). Without this, a page you merely visited could POST here and start or stop runs.
  There is no per-request CSRF token beyond that, and no general API rate limit outside the
  login path.
- Session files are **not encrypted**. Anyone with read access to the folder - including
  backup software and cloud-sync clients - can read your prompts. Keep `data/` out of synced
  folders if that matters to you.
- Session IDs are validated against `^[a-z0-9-]+$` and the static server refuses paths that
  escape `public/`, so neither can be used for directory traversal.

## Test

```bash
npm test
```

There is nothing to install either way. `npm test` runs two static checks first, then the unit
tests; `npm run check` runs just the checks.

**The static checks exist because both rules are otherwise unenforced.**

- `npm run erasable` - Node *strips* types, it never transforms them, so anything needing
  codegen (`enum`, `namespace` blocks, parameter properties, decorators, `import =`,
  `export =`) dies at runtime with `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. `tsconfig.json` sets
  `erasableSyntaxOnly`, but that only bites if you run `tsc`, and there is no TypeScript
  dependency here to run it - so enforcement was editor-only. A contributor without a
  TS-aware editor could add an `enum` and nothing would catch it until the file happened to
  be imported. Comments, strings and regex literals are blanked before scanning, so the word
  "enum" in a comment is not a violation.
- `npm run charcheck` - no em/en dashes or curly quotes in tracked files.

Full end-to-end without the GPU box: `npm run mock`, as described in
[Try it without a GPU](#try-it-without-a-gpu). Add it as an endpoint of kind `ollama` and
exercise all four modes.

## Manual checklist

- refresh the browser during a streaming turn, transcript re-syncs via SSE snapshot
- restart the server mid-session, session intact; roundtables resume via the Resume button
- unreachable endpoint, council marks the member errored and continues; roundtable
  offers Reroll
- model names containing `:` (e.g. `qwen3-coder:30b`) work everywhere
- long roundtable, context meter climbs; set "keep last N" to truncate with a moderator note

## Notes

- One generation at a time on each box, by design: a card that fits one 30B model does not fit
  two. Only a council uses more than one box at once. Which box an endpoint is on is judged by
  its address, so two ports on one machine take turns. A name and an IP for the same machine
  look like two, and would hand it two models at once - use the same one for both endpoints, or
  untick **run both boxes at the same time** in the council's setup.
- "Unload each model after its turn" in council setup, and the equivalent roundtable toggle,
  send `keep_alive: 0` so the box frees VRAM between speakers; otherwise the endpoint's
  default keep_alive applies. Worth turning on when a model only just fits, since a
  still-resident previous speaker can make the next model's load fail its memory estimate.
- Mid-stream stalls abort after 120s of silence. A slow first token (the model loading on the
  remote box, then reading the prompt) is expected and shown as "loading model", and gets its
  own 60-minute budget, counted from sending the request - the 120s idle timer only starts once
  bytes are actually arriving. Reading the prompt is most of that wait on a model that spills
  into system RAM: at 45-170 tokens a second, a 66K-token document takes 7 to 25 minutes before
  the first token. The cap exists because a box runs one generation at a time, so an endpoint
  that never answers would otherwise hold that slot until someone pressed Cancel.

## License

Public domain, via the [Unlicense](LICENSE). The exception is `public/vendor/pdfjs`, which is
Mozilla's and under the Apache License 2.0; [its README](public/vendor/pdfjs/README.md) says
where each file came from.
