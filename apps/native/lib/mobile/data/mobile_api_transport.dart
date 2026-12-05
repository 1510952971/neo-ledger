import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../domain/mobile_api_exception.dart';
import '../domain/mobile_diagnostics.dart';
import 'mobile_idempotency_key_store.dart';
import 'mobile_api_session_store.dart';

typedef MobileApiRequest = Future<http.Response> Function(
  String method,
  Uri uri,
  Map<String, String> headers,
  String? body,
);

/// Owns the HTTP boundary while leaving credentials in the session store.
class MobileApiTransport {
  MobileApiTransport({
    required this.session,
    MobileApiRequest? request,
    this.idempotencyKeys,
  }) : _request = request,
       _client = request == null ? http.Client() : null;

  final MobileApiSessionStore session;
  final MobileApiRequest? _request;
  final http.Client? _client;
  final MobileIdempotencyKeyStore? idempotencyKeys;

  void close() => _client?.close();

  Future<http.Response> send(
    String method,
    String path, {
    Map<String, dynamic>? body,
    bool includeCookie = true,
    Map<String, String>? extraHeaders,
  }) async {
    final baseUrl = session.baseUrl.replaceFirst(RegExp(r'/+$'), '');
    final apiPath = path.replaceFirst(RegExp(r'^/+'), '');
    final uri = Uri.parse('$baseUrl/$apiPath');
    final headers = <String, String>{
      'Accept': 'application/json',
      'Cache-Control': 'no-cache',
    };
    if (extraHeaders != null) headers.addAll(extraHeaders);
    if (body != null) headers['Content-Type'] = 'application/json';
    if (includeCookie &&
        session.hasSession &&
        _originOf(uri) == session.origin) {
      headers['Cookie'] = session.cookie!;
    }
    final encodedBody = body == null ? null : jsonEncode(body);
    final normalizedMethod = method.toUpperCase();
    final keyStore = idempotencyKeys;
    if (keyStore != null && _needsIdempotency(normalizedMethod, apiPath)) {
      try {
        return await keyStore.run(
          operation: 'native-http-${normalizedMethod.toLowerCase()}',
          request: {
            'method': normalizedMethod,
            'uri': uri.toString(),
            'body': encodedBody,
          },
          send: (key) => _sendOnce(normalizedMethod, uri, {
            ...headers,
            if (!headers.keys.any(
              (name) => name.toLowerCase() == 'idempotency-key',
            ))
              'Idempotency-Key': key,
          }, encodedBody),
        );
      } on ApiException catch (error) {
        MobileDiagnostics.instance.recordApiFailure(
          method: normalizedMethod,
          path: apiPath,
          statusCode: error.statusCode,
        );
        rethrow;
      }
    }
    try {
      return await _sendOnce(normalizedMethod, uri, headers, encodedBody);
    } on ApiException catch (error) {
      MobileDiagnostics.instance.recordApiFailure(
        method: normalizedMethod,
        path: apiPath,
        statusCode: error.statusCode,
      );
      rethrow;
    }
  }

  bool _needsIdempotency(String method, String path) {
    if (const {'GET', 'HEAD', 'OPTIONS'}.contains(method) ||
        !path.startsWith('api/')) {
      return false;
    }
    return !(path == 'api/auth' && method != 'PATCH') &&
        !path.startsWith('api/auth/') &&
        path != 'api/data/restore' &&
        path != 'api/security/webauthn' &&
        !path.startsWith('api/security/webauthn/') &&
        !(path == 'api/preferences' && method == 'POST');
  }

  Future<http.Response> _sendOnce(
    String method,
    Uri uri,
    Map<String, String> headers,
    String? body,
  ) async {
    final stopwatch = Stopwatch()..start();
    int? statusCode;
    try {
      final request = _request;
      final response =
          await (request != null
                  ? request(method, uri, headers, body)
                  : _sendWithClient(method, uri, headers, body))
              .timeout(const Duration(seconds: 20));
      statusCode = response.statusCode;
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw ApiException(_errorMessage(response), response.statusCode);
      }
      return response;
    } on ApiException {
      rethrow;
    } on TimeoutException {
      throw const ApiException('服务器响应超时，请检查网络后重试。');
    } catch (error) {
      throw ApiException('无法连接 ${session.baseUrl}：$error');
    } finally {
      stopwatch.stop();
      MobileDiagnostics.instance.recordApiDuration(
        method: method,
        path: uri.path,
        durationMs: stopwatch.elapsedMilliseconds,
        statusCode: statusCode,
      );
    }
  }

  dynamic decodeAny(http.Response response) {
    try {
      return jsonDecode(utf8.decode(response.bodyBytes));
    } catch (_) {
      throw const ApiException('服务器返回了无法解析的数据');
    }
  }

  Map<String, dynamic> decodeObject(http.Response response) {
    final value = decodeAny(response);
    if (value is! Map<String, dynamic>) {
      throw const ApiException('服务器响应格式无效');
    }
    return value;
  }

  Future<http.Response> _sendWithClient(
    String method,
    Uri uri,
    Map<String, String> headers,
    String? body,
  ) async {
    final request = http.Request(method, uri)
      ..headers.addAll(headers)
      ..followRedirects = false;
    if (body != null) request.body = body;
    final streamed = await _client!.send(request);
    return http.Response.fromStream(streamed);
  }

  static String _originOf(Uri uri) =>
      '${uri.scheme.toLowerCase()}://${uri.host.toLowerCase()}:${uri.hasPort ? uri.port : (uri.scheme == 'https' ? 443 : 80)}';

  String _errorMessage(http.Response response) {
    try {
      final decoded = jsonDecode(utf8.decode(response.bodyBytes));
      if (decoded is Map<String, dynamic>) {
        return '${decoded['error'] ?? decoded['message'] ?? '请求失败'}';
      }
    } catch (_) {}
    return '请求失败（HTTP ${response.statusCode}）';
  }
}
