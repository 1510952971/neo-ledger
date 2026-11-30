import 'package:flutter_test/flutter_test.dart';
import 'package:neo_ledger/mobile/data/mobile_api_session_store.dart';

void main() {
  late Map<String, String> values;
  late MobileApiSessionStore store;

  setUp(() {
    values = {};
    store = MobileApiSessionStore(
      read: (key) async => values[key],
      write: (key, value) async {
        values[key] = value;
      },
      delete: (key) async {
        values.remove(key);
      },
    );
  });

  test(
    'moves localhost to the default and keeps credentials on localhost',
    () async {
      values[MobileApiSessionStore.baseUrlStorageKey] = 'http://localhost:3000';
      values[MobileApiSessionStore.cookieStorageKey] =
          'neo_ledger_session=saved-session';
      values[MobileApiSessionStore.autoLogSecretStorageKey] = 'auto-log-secret';

      await store.load();

      expect(store.baseUrl, MobileApiSessionStore.defaultBaseUrl);
      // Legacy cookies are deliberately discarded because their origin was
      // not recorded, so they cannot be safely scoped to the new endpoint.
      expect(store.hasSession, isFalse);
      expect(store.cookie, isNull);
      expect(store.autoLogSecret, isEmpty);
      expect(values[MobileApiSessionStore.autoLogSecretStorageKey], 'auto-log-secret');
      expect(
        values[MobileApiSessionStore.baseUrlStorageKey],
        MobileApiSessionStore.defaultBaseUrl,
      );
    },
  );

  test('moves a saved OCI endpoint to NAS and requires fresh login', () async {
    values.addAll({
      MobileApiSessionStore.baseUrlStorageKey: MobileApiSessionStore.ociBaseUrl,
      MobileApiSessionStore.cookieStorageKey: 'neo_ledger_session=test',
      MobileApiSessionStore.cookieOriginStorageKey: 'https://ledger.985251.xyz:443',
      MobileApiSessionStore.autoLogSecretStorageKey: 'old-integration-token',
    });
    await store.load();
    expect(store.baseUrl, 'https://ledger-nas.985251.xyz');
    expect(store.migratedFromOci, isTrue);
    expect(store.hasSession, isFalse);
    expect(store.autoLogSecret, isEmpty);
    await store.load();
    expect(store.baseUrl, 'https://ledger-nas.985251.xyz');
    expect(store.autoLogSecret, isEmpty);
    expect(values[MobileApiSessionStore.autoLogSecretOriginStorageKey],
        'https://ledger.985251.xyz:443');
  });

  test(
    'normalizes server URL and captures only the app session cookie',
    () async {
      await store.setBaseUrl('  https://example.test/  ');
      await store.captureSetCookieHeader(
        'other=value; Path=/, neo_ledger_session=token-123; Secure; HttpOnly',
      );

      expect(store.baseUrl, 'https://example.test');
      expect(store.cookie, 'neo_ledger_session=token-123');
      expect(store.hasSession, isTrue);
      expect(
        values[MobileApiSessionStore.cookieStorageKey],
        'neo_ledger_session=token-123',
      );
    },
  );

  test('logout clears only the session cookie', () async {
    values[MobileApiSessionStore.cookieStorageKey] =
        'neo_ledger_session=saved-session';
    values[MobileApiSessionStore.baseUrlStorageKey] = 'https://example.test';
    values[MobileApiSessionStore.autoLogSecretStorageKey] =
        'integration-secret';
    await store.load();

    await store.logout();

    expect(store.hasSession, isFalse);
    expect(values, {
      MobileApiSessionStore.baseUrlStorageKey: 'https://example.test',
      MobileApiSessionStore.autoLogSecretStorageKey: 'integration-secret',
      MobileApiSessionStore.autoLogSecretOriginStorageKey:
          'https://example.test:443',
    });
  });
}
