import 'dart:convert';

/// Bounded in-memory metadata only; never stores API bodies, URLs or secrets.
class MobileDiagnostics {
  MobileDiagnostics({this.capacity = 20});

  static final instance = MobileDiagnostics();

  final int capacity;
  final List<_MobileDiagnosticEvent> _events = [];
  final List<_MobileSlowRequestEvent> _slowRequests = [];
  final List<_MobileSyncOperationEvent> _syncOperations = [];

  int get failureCount => _events.length;
  int get slowRequestCount => _slowRequests.length;
  int get syncOperationCount => _syncOperations.length;

  void recordApiFailure({
    required String method,
    required String path,
    required int? statusCode,
  }) {
    final normalizedMethod =
        const {
          'GET',
          'POST',
          'PUT',
          'PATCH',
          'DELETE',
        }.contains(method.toUpperCase())
        ? method.toUpperCase()
        : 'OTHER';
    final area = _areaFor(path);
    _events.add(
      _MobileDiagnosticEvent(
        method: normalizedMethod,
        area: area,
        statusCode: statusCode != null && statusCode >= 100 && statusCode <= 599
            ? statusCode
            : null,
      ),
    );
    if (_events.length > capacity) {
      _events.removeRange(0, _events.length - capacity);
    }
  }

  void recordApiDuration({
    required String method,
    required String path,
    required int durationMs,
    required int? statusCode,
  }) {
    if (durationMs < 750) return;
    final normalizedMethod =
        const {
          'GET',
          'POST',
          'PUT',
          'PATCH',
          'DELETE',
        }.contains(method.toUpperCase())
        ? method.toUpperCase()
        : 'OTHER';
    _slowRequests.add(
      _MobileSlowRequestEvent(
        method: normalizedMethod,
        area: _areaFor(path),
        durationMs: durationMs.clamp(0, 180000).toInt(),
        statusCode: statusCode != null && statusCode >= 100 && statusCode <= 599
            ? statusCode
            : null,
      ),
    );
    if (_slowRequests.length > capacity) {
      _slowRequests.removeRange(0, _slowRequests.length - capacity);
    }
  }

  void recordSyncOperation({
    required String source,
    required String stage,
    required int durationMs,
    required bool succeeded,
  }) {
    const safeSources = {'entry', 'manual', 'background'};
    const safeStages = {
      'local-persist',
      'queue-upload',
      'core-refresh',
      'total',
    };
    if (!safeSources.contains(source) || !safeStages.contains(stage)) return;
    _syncOperations.add(
      _MobileSyncOperationEvent(
        source: source,
        stage: stage,
        durationMs: durationMs.clamp(0, 180000).toInt(),
        succeeded: succeeded,
      ),
    );
    if (_syncOperations.length > capacity) {
      _syncOperations.removeRange(0, _syncOperations.length - capacity);
    }
  }

  String _areaFor(String path) {
    final segments = Uri.tryParse(path)?.pathSegments ?? const <String>[];
    final apiIndex = segments.indexOf('api');
    return apiIndex >= 0 && apiIndex + 1 < segments.length
        ? _safeAreas.contains(segments[apiIndex + 1])
              ? segments[apiIndex + 1]
              : 'other'
        : 'other';
  }

  String exportRedactedJson({
    required String appVersion,
    required String platform,
  }) {
    final safeVersion = RegExp(r'^[0-9A-Za-z.+-]{1,32}$').hasMatch(appVersion)
        ? appVersion
        : 'unknown';
    final safePlatform =
        const {
          'android',
          'ios',
          'linux',
          'macos',
          'windows',
          'web',
        }.contains(platform.toLowerCase())
        ? platform.toLowerCase()
        : 'other';
    return jsonEncode({
      'schemaVersion': 2,
      'appVersion': safeVersion,
      'platform': safePlatform,
      'apiFailures': _events.map((event) => event.toJson()).toList(),
      'slowApiRequests': _slowRequests.map((event) => event.toJson()).toList(),
      'syncOperations': _syncOperations.map((event) => event.toJson()).toList(),
    });
  }

  void clear() {
    _events.clear();
    _slowRequests.clear();
    _syncOperations.clear();
  }

  static const _safeAreas = {
    'accounts',
    'assets',
    'auth',
    'categories',
    'data',
    'forecast',
    'ledgers',
    'notifications',
    'offline-sync',
    'preferences',
    'recurring-tasks',
    'savings-goals',
    'security',
    'subscriptions',
    'sync',
    'transactions',
    'transfers',
  };
}

class _MobileDiagnosticEvent {
  const _MobileDiagnosticEvent({
    required this.method,
    required this.area,
    required this.statusCode,
  });

  final String method;
  final String area;
  final int? statusCode;

  Map<String, Object?> toJson() => {
    'method': method,
    'area': area,
    if (statusCode != null) 'status': statusCode,
  };
}

class _MobileSlowRequestEvent {
  const _MobileSlowRequestEvent({
    required this.method,
    required this.area,
    required this.durationMs,
    required this.statusCode,
  });

  final String method;
  final String area;
  final int durationMs;
  final int? statusCode;

  Map<String, Object?> toJson() => {
    'method': method,
    'area': area,
    'durationMs': durationMs,
    if (statusCode != null) 'status': statusCode,
  };
}

class _MobileSyncOperationEvent {
  const _MobileSyncOperationEvent({
    required this.source,
    required this.stage,
    required this.durationMs,
    required this.succeeded,
  });

  final String source;
  final String stage;
  final int durationMs;
  final bool succeeded;

  Map<String, Object?> toJson() => {
    'source': source,
    'stage': stage,
    'durationMs': durationMs,
    'result': succeeded ? 'ok' : 'error',
  };
}
