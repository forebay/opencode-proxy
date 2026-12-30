# opencode-proxy

Runs inside OpenCode and sends each of its requests to the AI provider that serves the model.

The models of every provider appear in OpenCode's own list. When a provider fails or reaches its limit, the proxy
answers with the reason or goes on with the next provider the user chose.

## Part of

- **spisor** installs and runs plugins for AI tools; its program `spisor-host` is in
  [spisor/library](https://github.com/spisor/library).
- **forebay** is the AI proxy built on it: a loader for each tool, a proxy for each tool, and connectors, which reach the providers.
  [opencode-loader](https://github.com/forebay/opencode-loader) brings this proxy into OpenCode, and
  [forebay-library](https://github.com/forebay/forebay-library) makes the decisions.

## State

Not released, and nobody has it installed yet. The versions up to 2.2.0 on GitHub are an older, different program, and
the npm package `opencode-proxy` belongs to someone else.

## Build and test

You need Node.js 22 or newer, CMake, a C compiler and [naula](https://github.com/naula/naula), which checks out the
other repositories at the commits `repo.json` names.

```
naula siblings
npm ci --prefix siblings/typescript
npm run build --prefix siblings/typescript
npm ci
npm test
```

## Reference

The rest is for people who work on this repository or build on it.

It is a weivel plugin that registers one service for
OpenCode's plugin API and asks forebay-library's C for every decision: what a request is, how its body reads, which
provider serves it, what to do when one fails and how each reply is written. The plugin holds only the I/O and the
order of the calls. It opens no socket, stores no credential and writes no OpenCode file.

It reaches C only through its host: it consumes the `forebay.flow.0` and `anthropic` services and the `forebay.connector`
capability by id through its context, sends what goes upstream through `spisor.http.2`, and reads its settings and writes its
log through `weivel.config` and `weivel.log`. It never loads a library itself.

## How OpenCode reaches it

An in-process entry in OpenCode's plugin folder imports weivel/typescript's in-process bundle
(`weivel-host-in-process.mjs`, with the pinned `node_modules/koffi` beside it), calls `startHost` over `runtime` with
`<loader id> in-process`, a run that serves its own process and never claims the loader, so every OpenCode process
hosts its own, asks
the running host for the service `opencode-proxy:opencode-plugin` and calls it with the context OpenCode hands a
plugin. The service is the `setup` of an OpenCode 2.x plugin: it answers the cleanup OpenCode calls when the project
folder unloads. OpenCode is a client and a server, and a plugin runs in the server, once per project folder. The entry
names a service id, never proxy code. The manifest declares `frontDoor`, so runtime runs this plugin only for the loaders
that require it, whatever the settings all loaders read enable.

`setup` adds the provider `<providerId>` through `provider.transform`: the package
`@opencode/ai/providers/anthropic-compatible`, which is OpenCode's own client for the Anthropic wire, the catalog's
models with their context and output limits, and as its key the placeholder authorization, without which the client
refuses to run. Each model is declared unable to take what only Anthropic's own API takes (system messages and effort in
the middle of a conversation, a thinking block binding), since OpenCode otherwise decides that by the model's id. A
model takes text alone, since the catalog does not say which takes images, and a Claude model names the family `claude`, by
which OpenCode compacts a session with a large context early. It never names a small one such as `claude-haiku`: OpenCode
would send the title of a session, with the user's text in it, there and not to the model the user chose.

OpenCode unloads and loads every plugin after one that changed, so an unload ends no request: it takes the registrations
back and answers `finished`, which settles once none of the requests runs any more, and until then the entry keeps the
host. `settled` answers the same at any time, so the entry finds a moment to stop the host at which no answer is cut.

Every request a session makes to that provider (`primary`, `compaction`, `title` and `generate`) reaches the
`http.request` hook, which sets the event's `response`, so OpenCode never opens a connection. OpenCode's
documentation shows that hook only for editing a request; setting the response is in its published types and code, and
`test/takeover.test.ts` guards it on every pinned version. No config file is edited and no credential is written.

A request whose event already holds a `response` is left alone, since another plugin answered it.

**Limit:** a request OpenCode makes outside a session (`ctx.experimental.generate`, which only another plugin calls)
runs no hook, so it goes to the provider's base URL, which no server answers, and fails.

**What a loader's entry works around, since OpenCode 2 offers a plugin of its server nothing better:**

- OpenCode loads plugins one after another and holds every prompt until all are loaded, so the entry starts the host
  beside it, and only a request for a model of this provider waits for it.
- OpenCode takes another vendor's model, without a word, for a prompt whose model it does not list, unless the session
  names it. So the entry keeps the models last offered in OpenCode's plugin store and lists them at once, and before a
  prompt it lists the model OpenCode would pick if it is this provider's and missing. OpenCode's terminal picks for
  itself and names the pick as if the user had, so while the host starts the entry holds a first prompt against what the
  user chose (the agent's model, the configured one, the terminal's own list of recent ones) and moves the session to
  the model meant. After `opencode.providerId` changed, a model last used under an earlier id is still this provider's.
- OpenCode's desktop app keeps the user's pick to itself, so the entry never moves its session, and leaves any prompt to
  a vendor the user set up alone. A prompt to one of OpenCode's free models that nobody is known to have chosen waits
  for the host. It is refused once when none comes, and not again until the host ran, or never while the user has
  `opencode-proxy` disabled. The app's is also refused, once a session, when a model of this provider was used before
  and the host only just came. `RULES` in the entry is the whole of it, row by row.
- OpenCode lays the providers the user configured over what a plugin lists. An id that is one of theirs is theirs: the
  entry answers no request to it, lists no model under it once the host is up, and tells so on its error output.
- OpenCode runs the hooks that stood when a request began, so the entry hands this `setup` a context of its own: it
  passes on to the `http.request` answer registered there, and lists what is offered through the `transform`.
- OpenCode has no message a plugin of its server could show, only a terminal's plugin has, and tells a hook's error as a
  bare status 500. A request that cannot be served is answered with the reason as its error.
- A server killed with its command, as a private one is on Windows, runs no plugin's cleanup, so the record of its run
  stays until the next start, which takes it for dead.

## Structure

- `src/plugin.ts`: activation; opens the catalog and registers `opencode-proxy:opencode-plugin`.
- `src/setup.ts`: `setup`, writing C's model entries as OpenCode's models and answering each request of the hook.
- `src/opencode.ts`: the part of OpenCode's plugin context the proxy uses, so nothing of OpenCode's is imported.
- `src/running-requests.ts`: the requests being answered in every project folder, each ended when OpenCode tells that
  its session was interrupted, failed or waits to ask again (OpenCode waits 5 minutes for a reply's head and tries 3
  more times). The hook hands over no abort signal, and only once the reply's head went back does OpenCode cancel the
  stream itself. What runs beside the execution is not ended: a title, a `generate`, and a compaction OpenCode computes
  ahead of need, which it announces with no `session.compaction.started`.
- `src/fetch.ts`: one request: `anthropic.route_request` with whether a body came; what the proxy answers itself, unless
  C sends it upstream, is a listing or lookup of models, from the catalog's entries through `anthropic.model_listing` or
  `model_lookup`, and a body C cannot read, with the reply of its decode; a messages body and a count of tokens are
  decoded by `anthropic.decode_request`, and every other request is walked by the operation of its route: another
  prompt, such as a batch, or a pass-through. No arrival is asked, since no request crossed a socket.
- `src/walk.ts`: the loop, `routing.step` until it answers done, performing each step and reporting how it went;
  exhaustion is answered by `anthropic.rate_limit_reply`, never by the upstream's own 429. Each provider call carries
  a random token, and the provider's `cancel` is called with it when OpenCode gives the request up, until the call's
  stream is released: it makes a waiting `next` answer soon, so the vendor's request ends with OpenCode's.
- `src/relay.ts`: a provider's stream through `anthropic.stream_encode`, one encoder per provider, and the error event
  C names when it fails after bytes went out; the stream is freed through the provider's `release_stream` when it
  offers one, OpenCode cancelling the request included.
- `src/outlet.ts`: the Response a request answers, whole or streamed, and the caller going away.
- `src/upstream-answer.ts`: one request over runtime's `spisor.http.2` and its answer, read chunk after chunk and released. The file
  is that of claude-code-proxy.
- `src/pass-through.ts`: the bytes `anthropic.own_service_body` answers, `routing.pass_through` and `reply_headers`, and `routing.failure` for
  an unreachable upstream. The request takes the proxy the environment names (`HTTPS_PROXY`, `ALL_PROXY`, not for a host in
  `NO_PROXY`), else the system's, and its answer goes back as it was sent, a redirect too, which nobody follows. It asks for
  `accept-encoding: identity`, since whoever reads a Response made in this process gets its bytes undecoded. A stop of the
  plugin waits up to three seconds for the requests still being answered.
- `src/catalog.ts`: the providers' models, kept by forebay-library's catalog object; it performs the asks and sets the
  timers C names and parks each request that waits on the round C names. A listing waits for an open round; any other
  request reads the catalog as it stands and waits only when a step answers refresh models. It tells `setup` when the
  models changed, which asks OpenCode to `reload` its providers, since OpenCode's server runs for days. It reports a
  provider that joins or leaves at once, so one that comes and goes between two requests counts too. An answer
  refused on its way into C, or by it, counts as failed, so the provider is asked again after the usual pause.
- `src/one-at-a-time.ts`: has C keep something in a file by one call at a time, since each takes one of the few workers that every
  request needs too, for seconds while another program holds the file; it tells the log once what went wrong,
  and a stop waits for it no longer than it is told to.
- `src/served-record.ts`: C's record of who served each model last, handed to every step and kept by `routing.keep_servers`. Both files
  are those of claude-code-proxy.
- `src/settings.ts`: each setting whole through `weivel.config`'s `get_tree`.
- `src/zone.ts`: the machine's zone offset and its en-US and en-GB short names at an instant, from `Intl`; C chooses
  the name a reset is given in.

## What reaches the upstream

A request that carries a prompt reaches it only while the user mapped no model and this session, which is as long as
OpenCode's process holds the host, was to run no provider. The decision is `routing.step`'s, over the slots `catalog_read`
answers and, before anything goes upstream or is refused, over what runtime's `spisor.session` tells of every enabled
`forebay.connector`.

| the provider that would serve the model | nothing mapped | something mapped |
| --- | --- | --- |
| runs | served by it | the same, or by the chain of the slot that is named like the model's whole id |
| runs, but no longer offers the picked or mapped model | 503 naming the model, which nobody else answers for | the same, or the next target |
| has not answered which models it serves, or its answer was refused | waits for the round, then 503 "has not answered yet", and 10 s after it was first asked "has not answered" | the same, naming it |
| ran in this session and left | 503 "is not running", naming it | the same |
| was to run and is starting, late, paused or not reached yet | 503 "is not there yet", naming it and the reason | the same |
| was to run and was given up, could not start or was left out | 503 "is not running", naming it and the reason | the same |
| runs, but the user switched it off | 503 "is switched off", naming it and how to go on | the same, or the next target |
| was enabled after the session began | the upstream | 503 naming it and what to do |
| was never to run in this session | the upstream | 503 "is not running", naming it |
| cannot be told, as the session's records cannot be read | 503 saying so | the same |

The `default` of the map answers next to nothing here: only a request that names no model, or a name in `routing.tierOrder` or
`routing.tierFallback`, which are both empty unless the user fills them. A model picked in OpenCode never goes to it.

A host keeps the providers it began with. **One switched off meanwhile gets no prompt from that moment**, from any
project folder, and none goes upstream for it. Before each request, and again right before a provider is called, the
proxy asks runtime's `spisor.session` which are off, which reads the loader's settings files and nothing else. An answer that is
running ends as it is, and a provider switched on again serves the next request. Its models leave OpenCode's list and come
back to it within about 2 seconds. Settings that cannot be read, as while an editor writes them, leave every
provider as it was, and the log says so once. What is switched off is the plugin that provides a provider, whatever name
the provider answers to be.

A count of tokens is answered as its message would be, but for a model that is served with an estimate made here, which
the log says; a batch and any other prompt is a 400 but in that one case, and so is every other request that came with a
body and every other write; a map that cannot be read makes all of them a 503 saying why. In that
one case `/v1/models`, a lookup and a body C cannot read go upstream too, as without the proxy. A doubled or trailing
slash and an escape in the path name the same request.

**A model that two providers offer is listed for each, as `<provider>:<model>`**, and one that a single provider offers by
its own id, unless that id holds a colon. The full id always means that provider: once that one
is gone it is refused, or goes on to what the user put behind that very model in a slot, which may be another provider's. A
prompt for the plain id of a model two offer goes by the user's slot that holds it; with none, to the running one of them that
served it last. With no such record, or with two slots that hold it at different providers, it is refused, naming the ids to pick from. While a provider may still answer that it offers the
model too, a plain id no slot holds waits for one round and is then refused, saying to try again, since OpenCode takes no id it does not list, unless the one that offers it
served it last; past a provider
that failed or is silent it is served, which the log and a line before the answer say.

**A plain id stays with the provider that served it**, also after a restart: which one that was stands in `served.json` in the
plugin's own folder. While that provider is down or silent the prompt is refused, naming it and the one that offers the model
too, rather than sent to somebody the user did not choose. Once the user switched it off or removed it, or it offers the model
no more, the other one serves, which the log says once (`beta serves ..., which alpha served before`) and a line before the answer.
C holds who served each model last in memory: read once at the start and again after each request, by one call at a time that no request
waits for. So what another running OpenCode wrote counts here from the prompt after the next one at the latest, or later while another
program holds the file; what this one learned itself counts at once. Of two choices the newer one stays in the file, whoever writes last;
a time more than ten minutes ahead counts as unknown. **Until the file was read once, a prompt whose
provider depends on it has it read again and waits for that, two seconds at most**, which C asks for by a step of its own: more than one
provider offers the model, or one does and the session has another that the user did not switch off. It then goes on as with an empty record, which the log
says once. After three such waits in vain a prompt waits a tenth of a second at most, enough for a file that can be opened again. What such a prompt chose never replaces a choice the
file turns out to hold. A stop tries a write that failed last once more and waits three seconds at most for the file; what is not written
by then is lost.

**The line stands before the first answer of each session**, once for each model and provider, since OpenCode's plugin interface
has no message to show a user of the desktop app: a toast belongs to a plugin of the terminal. An answer no user reads carries
none, that is a title, a summary or a session an agent began, which `session.get` tells, so a loader's entry has to hand that on.
OpenCode has two seconds to say so; without an answer nobody is told, which the log says.
It is taken off what this proxy sends later, to a provider and upstream, so no model behind it reads it. A session that goes on past
the proxy keeps the line, and the model reads it there: one whose user switches to a model of another provider of OpenCode. The
conversations inside a batch are sent as they came too. A block of the assistant that is exactly such a line is taken off too, whoever wrote it. When this
process starts again, a session may be told of the doubt again, not of the change.

**A provider's thinking reaches OpenCode with a marked signature**, `forebay:` before its own, and alone where the provider signed
nothing. The provider gets it back without the mark, and what it did not sign with an empty signature. What goes upstream in a
session without a provider goes without the marked thinking, which a service that signs its own would refuse. Thinking without the mark
goes there as it came, as an `upstream` may be a service whose models sign nothing; a block of a provider's that broke off before it
ended, unsigned, is such a one too. Thinking with a signature and no mark is another service's, so no provider gets it.

**The plain id of a model that several providers offer is always listed beside the full ones**, and its name says `(choose a provider)`
(`src/own-id.ts`). For an id it does not list OpenCode never asks the proxy: `run` ends with `Model unavailable`, and a window silently takes
another model, also one of another vendor (observed with 2.5.1 and 2.6.6, `test/opencode.test.ts`). A prompt for a plain id that nobody can
decide is refused, naming the full ids. The entry has the smallest sizes of those that offer the model, as each of them may come to answer.

**An id that was listed once stays listed until the process ends** (`src/listing.ts`), also when its last provider was signed out, crashed or
was switched off, and over a replaced host, with the sizes known last. A prompt for it is refused, naming the provider that offered it. The
list is made anew only when the providers or their models changed: no prompt and no reading of `served.json` has OpenCode list its models.

**A listed id without a colon is what a provider calls its model, one with a colon begins with its provider** (`src/own-id.ts`). So a model
whose own id holds a colon is listed by its full id alone, whoever else is there: `alpha:x:large`, never `x:large`, which C would read as the
provider `x`'s once that one is there, also in a session that goes on after a restart. A prompt that names such a model by its own id all the same,
typed by hand or from a setting, is refused, naming the full id (`src/refusals.ts`), unless a provider of that name is there, whose model it then means.

**The name of a slot goes before all that.** One with a colon in `routing.modelMap` is listed under that very name as long as somebody offers a model
of its list, and answered by what the user put there, also while a provider is there that it begins with the name of. Once listed it
stays, as every other id; without the slot a prompt for it is refused, saying so, rather than sent to whoever's model is called so.

What was listed is kept per plugin folder and never taken back, so it grows with every model a provider ever offered in the process.

**The full id that OpenCode is configured for is listed also while one provider alone offers the model**. `setup` reads it through
`model.transform`, which a loader's entry has to hand on, and which tells of it only where the front door is set up after OpenCode loaded its
other plugins (observed with 2.5.1 and 2.6.6, `test/opencode.test.ts`). Such an entry may list the id itself before the front door is up, but knows no sizes and
lets a prompt wait for a provider that lists it, about ten seconds. A full id that only an agent or a session names is the entry's to list.

**What was listed in an earlier process is not**, so without a loader's entry, which lists it by itself, a new window opens on another model the user
used, also one of another vendor, while the provider of ours is not there.

## What changes while OpenCode runs

**A model the user chooses answers from the next prompt on**, in every project folder. Before each request, and again after
each target that failed, the proxy asks runtime's `spisor.session` for `routing.modelMap` as it stands and hands it to the catalog, so
a prompt that runs follows the map too: one the user took out gets nothing, one they put in may be asked, and no target is
asked twice for one prompt. A file that is cut short or gone, or that holds no map, leaves the models as they were, and the
log says so once. The rest of the settings are read at the start.

**OpenCode's list follows within about 2 seconds, without a prompt**, since OpenCode reads it before it asks the proxy anything:
every 2 seconds the proxy looks whether the map or what is switched off changed. The map changes no name in the list, which
holds what the providers offer; it changes the sizes, each being the smallest of the targets a model goes to
(`served_entries`). OpenCode then shortens a conversation that is too long for a new, smaller target by itself before it
sends the next prompt (observed with 2.5.1 and 2.6.6, `test/opencode.test.ts`). A provider that is switched off keeps
counting with its size, so that switching one off shortens nothing.

**A provider that cannot serve leaves the prompt to the next target** at a 401, 402, 403, 410, 502, 503, 504 or 529, as one that
is limited does. After a 410, which says that a model went, the providers are asked anew for theirs.

**A model picked in OpenCode answers itself.** If it cannot, only the models the user put behind it in the model map are asked, in
their order; with none left, or once it is not offered any more, the prompt is a 503 that names it and says to pick another with
`/models`. A slot of the map that holds a part of its name changes nothing; one that is named like the whole id sends that id to
its chain. A plugin is asked only for a model it lists, also while another plugin of the same provider name has not answered yet.

**Before that, a provider's other accounts are asked**, each once and in the user's order, at a 401, 402, 403 or 429 that names the
account it happened on. The log says which one served. A limit that ends within five seconds is waited out once and the same
account asked again, up to half a second later by chance; OpenCode's interrupt ends the wait. A provider that cannot list its
accounts counts as having no other.

In a session with no provider and no map a loader's entry refuses a prompt itself, since nobody who took a model of this
provider meant the upstream: the service's `isBare` tells it, and every other refusal is this proxy's, whose reason names the provider.

OpenCode asks again after a 503 up to 10 times, telling the reason only as a retry, so each 503 carries
`x-should-retry: false` but "has not answered yet" and "is not there yet", which another try may end. The reason a provider is missing can hold paths and a plugin's own words, so it goes
to OpenCode's screen and the log alone, never upstream. After one that is not to be repeated OpenCode ends
the turn at once with the reason as its error, whatever the status, and `test/opencode.test.ts` holds it to that.

## Configuration

`plugin.json`'s `config.defaults` hold `upstream`, the placeholder authorization OpenCode's model client is given as
its key, OpenCode's provider id, name and base URL, and the routing profile under `routing`: no tier pattern, so every
provider's models are listed directly, the default limits and the command the no-model reply names. A stored
model map goes under `routing.modelMap`, each slot a list of `{provider, model}`. `settings` declares each of those
defaults by its dotted key, with its type, its layer (portable) and its label, which is what spisor-interface lists as
the proxy's settings.

**A model whose provider states no window is offered to OpenCode with `routing.defaultContext`**, 200,000 tokens, and the
log names it once. No loader's step stands between, as for Claude Code, and OpenCode takes 0 as unknown, which is worse
than a guess (observed with 2.6.6, the compacting with 2.5.1 too): it then never compacts ahead, only once the server refuses a prompt as too
long, and never lowers the maximum it asks for to the room left. With a window it does both, compacting at
170,000 of 200,000 tokens. So state the window of a smaller model at its provider, or set `routing.defaultContext`: a server
that cuts a long prompt without a word is noticed by neither. `/v1/models`, which another plugin may ask for, leaves a
size no provider stated out. `routing.defaultOutput` stands for an output limit nobody stated, since OpenCode sends that
number as the maximum of every request, and 32,000 when it is told 0.

## Testing

`npm test` builds forebay-library's `forebay_library` and spisor/library's `runtime` and test-only `runtime_testing`
with CMake into `native/` (`scripts/native.ts`), builds and type-checks, and runs vitest. Every temporary home is laid
out by `runtime_testing` through runtime's own writers, so its layout has one owner in C.

- `test/setup.test.ts` lays out a temporary home with the four `SPISOR_*` places under it, installs the proxy and the
  test provider of `test/fixtures/provider/` into it, runs `runtime` under weivel/typescript's `startHost` in process,
  and calls the service with a context of its own that records what is registered and sends requests through the hook.
  The proxy runs there under `test/fixtures/proxy/`, whose context withdraws a provider or offers it again when a test
  says so, as the host does with one that died or started. An upstream on this machine shows what would leak.
- `test/running-requests.test.ts` says for each order of a request and an event which requests end, under a clock of its
  own.
- `test/takeover.test.ts` runs a bare plugin, with nothing of ours in it, inside the real OpenCode: its `http.request`
  hook answers the request and a local server at the provider's base URL counts none.
- `test/opencode.test.ts` writes the in-process entry into an isolated OpenCode home and runs `opencode models` and
  `opencode run` against the test provider: one OpenCode after another, two at once, interrupted before and after its
  reply began, and with the entry loaded again meanwhile. It has every kind of request OpenCode sends decoded, and a run
  whose accounts are all limited end at once with the reset time. It asserts no OpenCode process left, no JavaScript
  listen after the entry loaded, the pinned koffi loaded, no `auth.json` or OpenCode config file, and nothing of the run
  under the real home's OpenCode and Bun folders.
- `test/opencode-version.json` pins the oldest OpenCode supported, which every system tests, and the newest, which Linux
  tests as well. A test file that runs OpenCode installs this system's package of each into
  `node_modules/.cache/opencode` once, which needs the network; the others need none.
- Every OpenCode run is `--standalone`, since otherwise it joins or starts the user's shared server on its fixed port.
  Only what needs a server that lives on starts one, on a free port and not on Windows. A run reaches nothing but
  this machine: every other address goes to a proxy that is not there.

The siblings are pinned in `repo.json` under `siblings/`, each nested one at the path its parent's build reads:
`typescript` with its `core`, `standard` and `conformance`, `forebay-library` with its `library`, `core`, `standard`
and `c`, and `library` with its `core`, `standard` and `c`. `siblings/typescript` is installed and built first
(`npm ci` and `npm run build` there), which needs CMake and a C compiler as the two native builds here do.

## License

[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
