# A2Z Jose (Flutter client)

Call Jose on a phone or Mac. Speech runs on the device. The app sends only text to the A2Z server, and the server enforces who you are and what you may do.

## Status: not built, not run

Written without a Flutter SDK or a device, so none of it has been compiled or tested. See "Before this ships" below.

## How sign-in works

1. In Slack run `/call-a2z`. The server checks your Slack ID against the A2Z user directory and sends a single-use link that expires in 2 minutes.
2. Open the link (`a2zjose://launch?token=…` or the `https://<origin>/voice.html#launch=…` link) or paste it. The app redeems it against the origin it was built with. A link for any other host is ignored.
3. The server returns a call token (10 minutes by default). It lives in memory only. Nothing is stored on disk. A shared dashboard key or a network address is never an identity.
4. Deactivate the person in the A2Z user directory and their next request fails with 401/403. The app shows "Your A2Z access was turned off."

## Speech

On-device only: Kokoro TTS, streaming STT and Silero VAD through sherpa_onnx. No audio leaves the phone. Replies are spoken sentence by sentence as they arrive (`clientSpeech` turns). The engine file `lib/speech/device_speech.dart` is a stub: the sherpa calls still need writing and device testing.

Push to talk is the only mode. iOS and browsers do not allow a background microphone or wake word, so the app stops listening when it is backgrounded.

## Before this ships

- Install Flutter, run `flutter pub get`, pin the versions that resolve, `flutter analyze`, `flutter test`.
- Pin real URLs and SHA-256 values in `lib/speech/model_store.dart`. Unpinned files are refused.
- Implement `DeviceSpeech` with sherpa_onnx. Test on one iPhone, one Android phone and one Mac.
- Measure time to first spoken sentence and compare the voice to today's Michael voice by ear. Record it in docs/MULTI-USER-ROLLOUT.md.
- Add `NSMicrophoneUsageDescription` (iOS/macOS), the `RECORD_AUDIO` permission (Android), the macOS audio-input entitlement, and the `a2zjose` URL scheme.
- Build with `--dart-define=A2Z_ORIGIN=https://<your published origin>`.
