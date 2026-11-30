/// Public endpoints used by the distributed Neo Ledger clients.
///
/// The compile-time override lets a release build choose the default domain
/// without changing request code. The published client moves old public
/// endpoints to NAS while preserving explicit self-hosted endpoints.
class NeoLedgerEndpoints {
  static const defaultBaseUrl = String.fromEnvironment(
    'NEO_LEDGER_DEFAULT_BASE_URL',
    defaultValue: 'https://ledger-nas.985251.xyz',
  );

  // Keep native update delivery on the already deployed public origin while
  // all account and ledger traffic moves to the NAS primary.
  static const updateBaseUrl = String.fromEnvironment(
    'NEO_LEDGER_UPDATE_BASE_URL',
    defaultValue: 'https://ledger.985251.xyz',
  );

  static const legacyBaseUrl = 'https://ledger.eyeme.online';

  static String nativeUpdateUrl({required int cacheBust}) =>
      '$updateBaseUrl/api/native-update?ts=$cacheBust';
}
