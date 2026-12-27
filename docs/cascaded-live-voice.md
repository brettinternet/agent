# Cascaded Live Voice (STT → main model → TTS)

Live Voice defaults to native speech-to-speech (STS) models (`gpt-realtime`,
Gemini Live, ElevenLabs/xAI realtime). The STS model talks to the user and calls
`delegate` whenever it needs the durable assistant. `provider: cascaded` is an
optional alternative that removes the realtime voice LLM:

```text
mic ─PCM16─▶ LiveAudioRelay ─▶ Deepgram Listen (nova-3, streaming STT)
                                   │ speech_final / UtteranceEnd
                                   ▼
                     LiveCallController ── delegate(verbatim transcript) ──▶ durable main model
                                                                                   │ message.created
                     LiveContextPolicy (bounded, restricted-host withholding) ◀───┘
                                   │ speakable only
                                   ▼
speaker ◀─PCM16─ LiveAudioRelay ◀─ Deepgram Speak (aura-2, streaming TTS)
```

Implementation: `src/channels/cascaded-voice.ts` (`CascadedLiveVoiceProvider`),
wired through the existing catalog in `src/channels/live-voice.ts`.

## Enabling

```yaml
channels:
  unharness:
    live_voice:
      enabled: true
      provider: cascaded # explicit opt-in; never selected by provider: auto
      # model: nova-3     # Deepgram STT model (default nova-3)
      # base_url: wss://api.deepgram.com  # override for self-hosted Deepgram
      # api_key_env: DEEPGRAM_API_KEY     # default
```

Set `DEEPGRAM_API_KEY` in `.env.local`. Voices are Deepgram Aura-2 voices
(`aura-2-thalia-en` default). Only the `websocket` transport is supported.

## Turn flow

1. Client PCM16 streams to Deepgram Listen with `interim_results`,
   `endpointing=300`, and `utterance_end_ms=1000`.
2. Interim results surface as live `input_transcript` updates. An utterance
   commits on `speech_final` (300 ms of silence) or, if noise prevents that, on
   `UtteranceEnd` (1 s word gap). Muting also commits the open utterance.
3. A committed utterance emits `user_speech_committed`, the finalized
   transcript, and one `delegate` action whose task is the verbatim transcript.
   `LiveCallController` keeps its gate: actions are accepted only on finalized
   user speech. The durable model input gets a short spoken-reply hint
   (`CASCADED_SPOKEN_REPLY_HINT`); the thread shows only the user's words.
4. Durable events pass through the unchanged `createAgentLiveContextPolicy`.
   `commentary` is ignored (the main model already has that context). Each
   `speakable` injection is unwrapped from its `[UNTRUSTED_CONTEXT]` frame,
   voice-LLM directives ("Tell the user to check their screen") are rewritten as
   direct speech ("Check your screen"), and the text is sent to Deepgram Speak.

## Measured latency

`bun scripts/bench-cascaded-voice.ts` drives the real provider, controller, and
agent context policy over loopback WebSockets against a Deepgram-compatible mock
with zero vendor latency, so it isolates the overhead this code adds.

Bun 1.4.5 on darwin/arm64, 500 iterations:

| Stage (ms)                                 | p50  | p95  | max  |
| ------------------------------------------ | ---- | ---- | ---- |
| STT `speech_final` → durable `delegate`    | 0.04 | 0.07 | 1.01 |
| Speakable reply → first TTS audio chunk    | 0.09 | 0.14 | 0.55 |
| Barge-in words → `interrupted` (client)    | 0.06 | 0.11 | 0.54 |
| Barge-in words → TTS `Clear` at the server | 0.07 | 0.13 | 0.55 |

Stale audio chunks surfaced after barge-in: 0.

Pipeline overhead is under 1 ms at p95, so end-to-end latency is entirely vendor
and model time. Those components were not measured here (no vendor credentials
in this environment). Re-measure them on real calls with the
`agent.live_voice.delegate` span (`/trace`) before choosing a default.

| Component                            | Native STS, answered by voice model | Native STS, delegated turn                 | Cascaded                                  |
| ------------------------------------ | ----------------------------------- | ------------------------------------------ | ----------------------------------------- |
| End of speech detection              | Provider VAD (`semantic_vad`)       | Provider VAD                               | 300 ms endpointing + STT finalization     |
| Reasoning                            | Voice model only                    | Voice model tool call + full durable turn  | Full durable turn                         |
| Speech generation                    | Same model streams audio            | Second voice-model response paraphrases it | TTS time to first byte                    |
| Model hops before first audio        | 1                                   | 3 (voice → durable → voice)                | 1 (durable) + TTS                         |
| Filler while the durable model works | Voice model can acknowledge         | Voice model can acknowledge                | Silence until the first assistant message |

Takeaways:

- Small talk is fastest on native STS: one model hears and speaks. Cascaded
  always pays a full durable turn, including tool calls, before any audio.
- Delegated turns (lookups, memory, actions) remove two voice-model hops with
  cascaded. The durable reply is spoken directly instead of being re-generated.
- Speech starts only when the durable model posts a complete assistant message,
  because the policy emits `speakable` on `message.created`. Token streaming
  into TTS would cut time to first audio further, but it needs a new policy hook
  so restricted-host withholding can still run before any text leaves the host.

## Barge-in behavior

| Aspect                      | Native STS (`realtime-ws` adapter)                   | Cascaded                                                                                  |
| --------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Trigger                     | Provider VAD `speech_started` (any voiced sound)     | First recognized words (interim transcript) while reply audio is pending or still playing |
| False positives             | Coughs, echo, or background speech can cut replies   | Needs recognized words; costs one interim-result interval                                 |
| Server-side cancel          | `response.cancel`, then ignore that response's audio | Deepgram `Clear`; all TTS audio is dropped until `Cleared` is acknowledged                |
| Client playback             | `interrupted` → relay sends `flush`                  | Same; a playback-end estimate keeps barge-in active while buffered audio is still playing |
| Reply arrives mid-utterance | Model queues its own response                        | Held until the user's utterance commits, then spoken in order                             |
| Client `flush` frame        | `response.cancel`                                    | Same `Clear` path, without emitting `interrupted`                                         |

Known gaps: the assistant transcript records the full reply even when it was cut
off. Echo suppression relies on the client's `getUserMedia` echo cancellation,
as with native STS.

## Cost

Cost per call minute is structurally different:

- **Native STS** bills audio tokens for speech in both directions, plus the
  growing conversation context on every response. Delegated turns also pay for
  the durable model turn and a second voice response.
- **Cascaded** bills streaming STT per audio minute sent (the whole unmuted
  call, silence included), TTS per character spoken, and the durable model per
  turn. There is no voice LLM and no context re-billing for audio.

Reference list prices at the time of writing (verify before relying on them):
Deepgram Nova-3 streaming about $0.0077/min and Aura-2 TTS about $0.030 per 1k
characters. OpenAI `gpt-realtime` audio is about $32 per 1M input tokens and $64
per 1M output tokens (about 600 input and 1,200 output audio tokens per minute).
A minute of assistant speech is roughly 900 characters.

| Per minute of conversation (50% user, 50% assistant speech) | Native `gpt-realtime` | Cascaded (Deepgram) |
| ----------------------------------------------------------- | --------------------- | ------------------- |
| Listening                                                   | ≈ $0.010–0.019        | ≈ $0.008            |
| Speaking                                                    | ≈ $0.038              | ≈ $0.014            |
| Context re-billed per response                              | Grows with call       | None                |
| Durable model                                               | Delegated turns only  | Every turn          |

Cascaded is cheaper on the voice side but runs the main model on every
utterance, including small talk. Whether it is cheaper overall depends on the
primary model's price and on how often native STS already delegates. Call
minutes still count against `daily_budget_minutes` under the provider id
`cascaded:deepgram`, and `/usage` estimates the voice side at $0.02 per call
minute; durable model turns are metered by the normal spend ledger.

## Policy and security

- `LiveContextPolicy` guarantees hold: raw `tool.completed` output is never
  spoken, summaries are bounded, and restricted-host content is withheld because
  Deepgram is a third party. Only `self_hosted` may opt in to restricted
  context.
- There is no voice LLM, so injected text in tool labels or replies is only
  synthesized, never interpreted. The only action the provider emits is
  `delegate` on committed user speech.
- Approvals stay screen-only. Spoken answers to open questions become normal
  follow-up messages rather than `answer_question` actions.
- Call audio goes to Deepgram over TLS, which today is classical cryptography,
  as with every hosted Live Voice provider. Use a self-hosted Deepgram
  `base_url` on a trusted network to keep audio on-host.

## When to choose it

Keep native STS as the default for conversational speed and natural
back-channel. Choose `provider: cascaded` when every spoken turn should be
answered by the primary durable model directly, with its tools, memory, and
reasoning and no delegation hop, and when a pause before each reply is
acceptable. Revisit the default once real native STS usage data is available.
