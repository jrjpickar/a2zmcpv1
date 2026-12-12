import 'dart:async';
import 'package:app_links/app_links.dart';
import 'package:flutter/material.dart';
import 'api/voice_api.dart';
import 'session/call_session.dart';
import 'speech/device_speech.dart';
import 'speech/sentence_speaker.dart';

/// Build with --dart-define=A2Z_ORIGIN=https://your-a2z-origin . Links for any other host are refused.
const origin = String.fromEnvironment('A2Z_ORIGIN');

void main() => runApp(const JoseApp());

class JoseApp extends StatefulWidget {
  const JoseApp({super.key});
  @override
  State<JoseApp> createState() => _JoseAppState();
}

class _JoseAppState extends State<JoseApp> with WidgetsBindingObserver {
  late final CallSession call;
  final link = TextEditingController();
  StreamSubscription<Uri>? _links;

  @override
  void initState() {
    super.initState();
    final speech = DeviceSpeech();
    call = CallSession(api: HttpVoiceApi(origin: origin), stt: speech, tts: speech, speaker: SentenceSpeaker(speech), origin: origin);
    WidgetsBinding.instance.addObserver(this);
    _links = AppLinks().uriLinkStream.listen((uri) => call.signIn(uri.toString()));
  }

  // A phone that slept or lost signal re-checks the call instead of assuming it is still live.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && call.signedIn) call.reconnect();
    if (state == AppLifecycleState.paused) call.interrupt(); // no background microphone on iOS or the browser
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _links?.cancel();
    link.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'Call Jose',
        home: Scaffold(
          appBar: AppBar(title: const Text('Call Jose')),
          body: StreamBuilder<CallSnapshot>(
            stream: call.changes,
            initialData: call.snapshot,
            builder: (context, snap) {
              final s = snap.data!;
              final signedIn = call.signedIn;
              return Padding(
                padding: const EdgeInsets.all(16),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  if (origin.isEmpty) const Text('This build has no A2Z origin. Rebuild with --dart-define=A2Z_ORIGIN=…'),
                  if (!signedIn) ...[
                    const Text('Run /call-a2z in Slack, then open the link here or paste it below.'),
                    TextField(controller: link, decoration: const InputDecoration(labelText: 'Call link')),
                    FilledButton(onPressed: () => call.signIn(link.text), child: const Text('Start call')),
                  ] else ...[
                    FilledButton(
                      onPressed: s.state == CallState.ready || s.state == CallState.speaking ? call.talk : null,
                      child: Text(s.state == CallState.listening ? 'Listening…' : 'Push to talk'),
                    ),
                    OutlinedButton(onPressed: call.interrupt, child: const Text('Stop')),
                    OutlinedButton(onPressed: call.reconnect, child: const Text('Reconnect')),
                    TextButton(onPressed: call.logout, child: const Text('Sign out')),
                  ],
                  const SizedBox(height: 16),
                  if (s.message.isNotEmpty) Text(s.message),
                  if (s.transcript.isNotEmpty) Text('You: ${s.transcript}'),
                  if (s.answer.isNotEmpty) Text('Jose: ${s.answer}'),
                ]),
              );
            },
          ),
        ),
      );
}
