package online.eyeme.neoledger.companion;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.UUID;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class SettingsStore {
    static final String ACTION_STATUS = "online.eyeme.neoledger.companion.STATUS";
    private static final String PREFS = "neo_companion";
    private static final String KEY_ALIAS = "neo_ledger_companion_token";
    private static final String TOKEN = "token_encrypted";
    private static final String ENDPOINT_MIGRATION_REQUIRED = "endpoint_migration_required";
    private static final String OCI_HOST = "ledger.985251.xyz";

    static final class TestEvent {
        final String id;
        final String occurredAt;

        TestEvent(String id, String occurredAt) {
            this.id = id;
            this.occurredAt = occurredAt;
        }
    }

    private final Context context;
    private final SharedPreferences preferences;

    SettingsStore(Context context) {
        this.context = context.getApplicationContext();
        preferences = this.context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    void save(String endpoint, String token, int ledgerId, boolean wechat, boolean alipay,
              boolean marketApps, String extraPackages) throws Exception {
        EndpointNormalizer.validateBaseUrl(endpoint);
        if (isOciEndpoint(endpoint)) {
            throw new IllegalArgumentException("自动记账目标已切换为 NAS，请使用 NAS 地址和新生成的连接密钥");
        }
        if (requiresEndpointReconfigure() && token.trim().equals(token())) {
            throw new IllegalArgumentException("旧 OCI 自动记账密钥不能用于 NAS；请在 NAS 重新生成连接密钥");
        }
        // Archive the old endpoint's pending events and deduplication state
        // before enabling delivery to another server.
        new PendingEventStore(context).ensureInitialized();
        preferences.edit()
                .putString("endpoint", EndpointNormalizer.transactionEndpoint(endpoint))
                .putString(TOKEN, encrypt(token.trim()))
                .putInt("ledger_id", Math.max(1, ledgerId))
                .putBoolean("wechat", wechat)
                .putBoolean("alipay", alipay)
                .putBoolean("market_apps", marketApps)
                .putString("extra_packages", extraPackages.trim())
                .putBoolean(ENDPOINT_MIGRATION_REQUIRED, false)
                .apply();
    }

    String endpoint() { return preferences.getString("endpoint", ""); }
    String deviceId() {
        String existing = preferences.getString("device_id", "");
        if (!existing.isEmpty()) return existing;
        String created = "android-" + UUID.randomUUID();
        preferences.edit().putString("device_id", created).apply();
        return created;
    }
    int ledgerId() { return preferences.getInt("ledger_id", 1); }
    boolean wechatEnabled() { return preferences.getBoolean("wechat", true); }
    boolean alipayEnabled() { return preferences.getBoolean("alipay", true); }
    boolean marketAppsEnabled() { return preferences.getBoolean("market_apps", true); }
    String extraPackages() { return preferences.getString("extra_packages", ""); }
    boolean configured() {
        return !requiresEndpointReconfigure() && !endpoint().isEmpty() && !token().isEmpty();
    }
    boolean requiresEndpointReconfigure() {
        if (preferences.getBoolean(ENDPOINT_MIGRATION_REQUIRED, false)) return true;
        if (!isOciEndpoint(endpoint())) return false;
        preferences.edit().putBoolean(ENDPOINT_MIGRATION_REQUIRED, true).apply();
        return true;
    }
    String lastStatus() { return preferences.getString("last_status", "尚未发送通知"); }
    String lastCaptured() { return preferences.getString("last_captured", "尚未捕获支付通知"); }
    long listenerConnectedAt() { return preferences.getLong("listener_connected_at", 0); }
    int accessibilityEventCount() {
        return preferences.getInt("accessibility_event_count", 0);
    }
    int accessibilityScanCount() {
        return preferences.getInt("accessibility_scan_count", 0);
    }
    int accessibilityRecognizedCount() {
        return preferences.getInt("accessibility_recognized_count", 0);
    }
    int accessibilityRejectedCount() {
        return preferences.getInt("accessibility_rejected_count", 0);
    }
    String lastAccessibilityPackage() {
        return preferences.getString("last_accessibility_package", "");
    }
    String lastAccessibilityReason() {
        return preferences.getString("last_accessibility_reason", "");
    }
    long lastAccessibilityScanAt() {
        return preferences.getLong("last_accessibility_scan_at", 0);
    }

    void recordAccessibilityEvent(String source, int eventType) {
        preferences.edit()
                .putInt("accessibility_event_count", preferences.getInt("accessibility_event_count", 0) + 1)
                .putString("last_accessibility_source", source == null ? "支付应用" : source)
                .putInt("last_accessibility_event_type", eventType)
                .putLong("last_accessibility_event_at", System.currentTimeMillis())
                .apply();
    }

    void recordAccessibilityScan(String source, boolean completed, String reason) {
        recordAccessibilityScan(source, "", completed, reason, 0);
    }

    void recordAccessibilityScan(String source, String packageName, boolean completed,
                                 String reason, int eventType) {
        String safeSource = source == null || source.isEmpty() ? "支付应用" : source;
        String safeReason = reason == null || reason.isEmpty() ? "未提供原因" : reason;
        String detail = completed ? "识别到支付完成页" : "收到界面但未判定为支付完成页（" + safeReason + "）";
        SharedPreferences.Editor editor = preferences.edit()
                .putInt("accessibility_scan_count", preferences.getInt("accessibility_scan_count", 0) + 1)
                .putString("last_accessibility_scan", safeSource + "：" + detail)
                .putString("last_accessibility_package", packageName == null ? "" : packageName)
                .putString("last_accessibility_reason", safeReason)
                .putLong("last_accessibility_scan_at", System.currentTimeMillis());
        // OCR retries use eventType=0. Keep the last real accessibility
        // event type so the diagnostic screen remains useful after a retry.
        if (eventType > 0) {
            editor.putInt("last_accessibility_scan_event_type", eventType);
        }
        if (completed) {
            editor.putInt("accessibility_recognized_count",
                    preferences.getInt("accessibility_recognized_count", 0) + 1);
        } else {
            editor.putInt("accessibility_rejected_count",
                    preferences.getInt("accessibility_rejected_count", 0) + 1);
        }
        editor.apply();
    }

    String accessibilitySummary() {
        int events = preferences.getInt("accessibility_event_count", 0);
        if (events == 0) return "无障碍事件：尚未收到已配置支付 App 的界面事件";
        String source = preferences.getString("last_accessibility_source", "支付应用");
        String scan = preferences.getString("last_accessibility_scan", "尚未完成界面解析");
        return "无障碍事件：已收到 " + events + " 次；扫描 "
                + accessibilityScanCount() + " 次；识别成功 " + accessibilityRecognizedCount()
                + " 次；拒绝 " + accessibilityRejectedCount() + " 次；最近事件为 " + source
                + "；最近扫描：" + scan;
    }

    String token() {
        try {
            String value = preferences.getString(TOKEN, "");
            return value.isEmpty() ? "" : decrypt(value);
        } catch (Exception ignored) {
            return "";
        }
    }

    private boolean isOciEndpoint(String value) {
        try {
            URI uri = new URI(EndpointNormalizer.baseUrl(value));
            return OCI_HOST.equalsIgnoreCase(uri.getHost());
        } catch (Exception ignored) {
            return false;
        }
    }

    void status(String value) {
        preferences.edit().putString("last_status", value).apply();
    }

    void captured(String value, int pending) {
        String safe = value.length() > 160 ? value.substring(0, 160) + "…" : value;
        preferences.edit()
                .putString("last_captured", safe)
                .apply();
    }

    void recordCandidate(String source, boolean queued, int pending) {
        String safe = source == null || source.isEmpty() ? "支付应用" : source;
        int candidates = preferences.getInt("candidate_count", 0) + 1;
        SharedPreferences.Editor editor = preferences.edit()
                .putInt("candidate_count", candidates)
                .putString("last_captured", queued
                        ? safe + "：已识别支付事件，已加入发送队列"
                        : safe + "：重复支付候选已拦截，未重复入队");
        if (queued) editor.putInt("queued_count", preferences.getInt("queued_count", 0) + 1);
        else editor.putInt("deduped_count", preferences.getInt("deduped_count", 0) + 1);
        editor.putString("last_status", queued
                        ? "已识别，待发送 " + pending + " 条"
                        : "已去重，待发送 " + pending + " 条")
                .apply();
    }

    void recordDelivery(HttpSender.Result result) {
        SharedPreferences.Editor editor = preferences.edit().putString("last_status", result.message);
        if (result.ok && result.duplicate)
            editor.putInt("deduped_count", preferences.getInt("deduped_count", 0) + 1);
        else if (result.ok)
            editor.putInt("delivered_count", preferences.getInt("delivered_count", 0) + 1);
        else
            editor.putInt("failed_count", preferences.getInt("failed_count", 0) + 1);
        editor.apply();
    }

    String deliverySummary() {
        return "累计：识别 " + preferences.getInt("candidate_count", 0)
                + " · 入队 " + preferences.getInt("queued_count", 0)
                + " · 已入账 " + preferences.getInt("delivered_count", 0)
                + " · 已去重 " + preferences.getInt("deduped_count", 0)
                + " · 失败 " + preferences.getInt("failed_count", 0);
    }

    void listenerConnected() {
        preferences.edit().putLong("listener_connected_at", System.currentTimeMillis()).apply();
    }

    /**
     * Reuses one test event for the current endpoint and ledger. Repeating the
     * test therefore exercises idempotent retries instead of adding another
     * ¥0.01 entry or causing an idempotency conflict because its time changed.
     */
    TestEvent testEvent() {
        String scope = endpoint() + "|" + ledgerId();
        String savedScope = preferences.getString("test_event_scope", "");
        String id = preferences.getString("test_event_id", "");
        String occurredAt = preferences.getString("test_event_time", "");
        if (scope.equals(savedScope) && !id.isEmpty() && !occurredAt.isEmpty())
            return new TestEvent(id, occurredAt);

        TestEvent event = new TestEvent(
                "android-companion-test:" + UUID.randomUUID(),
                ApiTime.now());
        preferences.edit()
                .putString("test_event_scope", scope)
                .putString("test_event_id", event.id)
                .putString("test_event_time", event.occurredAt)
                .apply();
        return event;
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY_ALIAS))
            return ((KeyStore.SecretKeyEntry) store.getEntry(KEY_ALIAS, null)).getSecretKey();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    private String encrypt(String value) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "." +
                Base64.encodeToString(encrypted, Base64.NO_WRAP);
    }

    private String decrypt(String value) throws Exception {
        String[] parts = value.split("\\.", 2);
        if (parts.length != 2) return "";
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
        return new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
    }
}
