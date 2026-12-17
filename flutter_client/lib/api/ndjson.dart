import 'dart:async';
import 'dart:convert';

/// Splits a byte stream of newline-delimited JSON into events.
/// A line that is not a JSON object is dropped. A partial last line is never emitted.
Stream<Map<String, dynamic>> ndjsonEvents(Stream<List<int>> bytes) async* {
  final lines = bytes.transform(utf8.decoder).transform(const LineSplitter());
  await for (final line in lines) {
    if (line.trim().isEmpty) continue;
    try {
      final value = jsonDecode(line);
      if (value is Map<String, dynamic>) yield value;
    } on FormatException {
      continue;
    }
  }
}
