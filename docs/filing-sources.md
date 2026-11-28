# 财报下载渠道 / Filing download sources

`invest_download` 的默认路由按市场区分：

- **美股**：SEC EDGAR 优先（company_tickers → submissions → filing index）。
- **港股 / A 股**：巨潮资讯（CNINFO）原始 PDF 优先；只有当巨潮下载失败时，
  才退回原链路「官方页面（披露易 / 巨潮公告检索）→ 东方财富」。

巨潮资讯直接下载 `static.cninfo.com.cn` 上的公告原始 PDF，无需登录；
文件名格式为 `CN_<ticker>_<披露日期>_<TYPE>_<公告ID>.pdf`。港股使用 `hke`
栏目并以 `业绩` 为关键词；A 股按年报/半年报/一季报/三季报栏目检索。
东方财富风控可能返回极小或空白文件，因此仅作为最后兜底；下载器会拒绝
小于 20 KB 或非 `%PDF` 开头的占位文件，并将其计为异常而非事实。

调用参数：

- `source=auto`（默认）：美股走 SEC；港股/A 股走巨潮优先、失败再兜底。
- `source=cninfo`：仅走巨潮资讯原始 PDF（推荐在东方财富风控时使用）。
- `source=eastmoney`：仅走东方财富（旧行为）。
- `source=sec`：仅走 SEC EDGAR（美股官方页面）。

巨潮检索有速率限制（默认每 400ms 一次、每分钟不超过 10 次）；遇到
“查询频繁请稍后再试”会退避 30 秒后重试，仍失败则计入 warnings，
不会出现伪造的“下载成功”。orgId 从 `all_stock.json` 缓存解析（30 天
有效期），港股使用 `gshk` + 7 位代码，A 股可回退 `topSearch/query`。
