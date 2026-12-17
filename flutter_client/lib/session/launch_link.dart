/// Reads the single-use token out of a /call-a2z link, or returns null.
/// Only the token is taken. The server address always comes from the app's own configuration, never from the link,
/// so a crafted link cannot send a sign-in token to another host.
String? launchTokenFrom(String link, {required String configuredOrigin}) {
  final uri = Uri.tryParse(link.trim());
  if (uri == null) return null;
  String? token;
  if (uri.scheme == 'a2zjose') {
    token = uri.queryParameters['token'] ?? Uri.splitQueryString(uri.fragment.isEmpty ? '' : uri.fragment)['launch'];
  } else if (uri.scheme == 'https' && '${uri.scheme}://${uri.authority}' == configuredOrigin) {
    token = Uri.splitQueryString(uri.fragment.isEmpty ? '' : uri.fragment)['launch'];
  } else {
    return null;
  }
  if (token == null) return null;
  return RegExp(r'^[\w-]{1,1024}\.[\w-]{43}$').hasMatch(token) ? token : null;
}
