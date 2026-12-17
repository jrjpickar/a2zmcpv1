import 'dart:io';
import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;

/// One speech model file. The app refuses to use a file unless its SHA-256 is pinned here and matches.
class ModelFile {
  const ModelFile({required this.name, required this.url, required this.sha256});
  final String name;
  final String url;
  final String sha256; // lowercase hex. Empty means "not pinned yet": the file is refused (fail closed).
}

class ModelIntegrityException implements Exception {
  ModelIntegrityException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// Checks bytes against the pinned hash. Pure, so it can be tested without a device.
void verifyModelBytes(ModelFile file, List<int> bytes) {
  if (file.sha256.isEmpty) throw ModelIntegrityException('${file.name}: no pinned SHA-256. Pin it in the model manifest first.');
  final actual = sha256.convert(bytes).toString();
  if (actual != file.sha256.toLowerCase()) throw ModelIntegrityException('${file.name}: checksum mismatch. The file was not used.');
}

/// Downloads each model once into [directory], verifies it, and never keeps an unverified file.
class ModelStore {
  ModelStore(this.directory, {http.Client? client}) : _client = client ?? http.Client();
  final Directory directory;
  final http.Client _client;

  Future<File> ensure(ModelFile model) async {
    final target = File('${directory.path}/${model.name}');
    if (await target.exists()) {
      try {
        verifyModelBytes(model, await target.readAsBytes());
        return target;
      } on ModelIntegrityException {
        await target.delete();
      }
    }
    final response = await _client.get(Uri.parse(model.url)).timeout(const Duration(minutes: 10));
    if (response.statusCode != 200) throw ModelIntegrityException('${model.name}: download failed (${response.statusCode}).');
    verifyModelBytes(model, response.bodyBytes);
    await directory.create(recursive: true);
    await target.writeAsBytes(response.bodyBytes, flush: true);
    return target;
  }
}

/// UNVERIFIED manifest. URLs and hashes must be filled from the official sherpa-onnx model releases and checked by a person.
/// Until they are pinned, [ModelStore.ensure] refuses every file and the app shows "device speech unavailable".
const kokoroModels = <ModelFile>[
  ModelFile(name: 'kokoro-model.onnx', url: '', sha256: ''),
  ModelFile(name: 'kokoro-voices.bin', url: '', sha256: ''),
  ModelFile(name: 'stt-model.onnx', url: '', sha256: ''),
  ModelFile(name: 'silero-vad.onnx', url: '', sha256: ''),
];
