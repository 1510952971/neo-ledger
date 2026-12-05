import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../mobile/domain/mobile_diagnostics.dart';

class MobileDiagnosticsSheet extends StatelessWidget {
  const MobileDiagnosticsSheet({
    required this.appVersion,
    required this.platform,
    super.key,
  });

  final String appVersion;
  final String platform;

  @override
  Widget build(BuildContext context) {
    final diagnostics = MobileDiagnostics.instance;
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          20,
          12,
          20,
          MediaQuery.viewInsetsOf(context).bottom + 24,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text('隐私诊断', style: Theme.of(context).textTheme.headlineSmall),
            const SizedBox(height: 10),
            const Text(
              '诊断只保存在本次运行内存。最多保留 20 条 API 失败、慢请求和同步阶段摘要；只含版本、平台、接口类别、耗时和状态，不含账单、账号、网址、请求内容或令牌。复制后由你检查并自行决定是否发送。',
            ),
            const SizedBox(height: 10),
            Text(
              '当前暂存：失败 ${diagnostics.failureCount} 条 · 慢请求 ${diagnostics.slowRequestCount} 条 · 同步阶段 ${diagnostics.syncOperationCount} 条',
            ),
            const SizedBox(height: 12),
            FilledButton.icon(
              onPressed: () async {
                await Clipboard.setData(
                  ClipboardData(
                    text: diagnostics.exportRedactedJson(
                      appVersion: appVersion,
                      platform: platform,
                    ),
                  ),
                );
                if (context.mounted) {
                  ScaffoldMessenger.of(context).showSnackBar(
                    const SnackBar(content: Text('脱敏诊断摘要已复制，可检查后自行发送')),
                  );
                }
              },
              icon: const Icon(Icons.copy_outlined),
              label: const Text('复制脱敏诊断摘要'),
            ),
            TextButton.icon(
              onPressed: () {
                diagnostics.clear();
                Navigator.pop(context);
              },
              icon: const Icon(Icons.delete_outline),
              label: const Text('清除本次诊断摘要'),
            ),
          ],
        ),
      ),
    );
  }
}
