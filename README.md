# HKTransportGuide · 香港公共交通實時到站時間 App

手機優先 Web App / PWA，整合香港全六大陸上公共交通營辦商的官方實時到站數據（ETA），支援**GitHub Pages 線上版（手機 HTTPS 真實 GPS 定位）**及**本機 Python + SQLite 模式**。

- **線上 PWA 網址**：https://davidshek.github.io/HKTransportGuide/

## 核心功能
- **六大香港陸上交通**：九巴／龍運（KMB/LWB）、城巴（CTB）、港鐵重鐵（MTR）、專線小巴（GMB）、輕鐵（LRT）、港鐵巴士（MTR Bus）。
- **附近車站與迷你地圖**：GPS 定位（支援常用地點快選與地政總署地點搜尋），預設高速 ETA 卡片列表，可一鍵切換 Leaflet 互動迷你地圖。
- **多程接駁自動匹配與等候時間計算**：支援 2 至 4 程路線串聯，自動根據經緯度搜尋相鄰路線之間重疊／鄰近的轉車站配對，支援「未上車」與「已在車上」模式，並可微調車程與步行時間，即時計算每段接駁要等幾分鐘。
- **自訂分組 Bookmark**：同時收藏單程路線車站及多程接駁組合（本機模式儲於 SQLite；GitHub Pages 模式儲於瀏覽器 `localStorage`），兩者 JSON 匯出／匯入格式完全互通。
- **體驗細節**：繁體中文預設＋一鍵中英切換、深／淺色模式（跟隨系統及手動切換）、每 30 秒自動更新 ETA。

## 官方開放數據來源（免 API Key，全部支援 CORS）
- 九巴／龍運：`https://data.etabus.gov.hk/v1/transport/kmb`（[DATA.GOV.HK](https://data.gov.hk)）
- 城巴 v2：`https://rt.data.gov.hk/v2/transport/citybus`（[DATA.GOV.HK](https://data.gov.hk)）
- 專線小巴：`https://data.etagmb.gov.hk`（運輸署 [DATA.GOV.HK](https://data.gov.hk)）
- 港鐵重鐵／輕鐵／港鐵巴士：`https://rt.data.gov.hk/v1/transport/mtr/...` 及 `https://opendata.mtr.com.hk/data/*.csv`（[DATA.GOV.HK](https://data.gov.hk)）
- 香港地點搜尋與車站座標定位：`https://www.map.gov.hk/gs/api/v1.0.0/locationSearch`（地政總署）

## 雙模式運行與部署

### 1. 本機模式（Python + SQLite）
```bash
python3 -m backend.server
```
啟動後開啟瀏覽器前往：`http://localhost:8788`（可透過 `HKTG_PORT` 與 `HKTG_HOST` 調整）。

### 2. GitHub Pages 靜態建置與自動更新
- 透過 [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) 於每次 push 到 `main`、手動觸發，或每日香港時間 05:30 自動同步六大香港官方路線／車站資料並部署至 GitHub Pages。
- 本機亦可用以下指令手動建置純靜態 `dist/`：
```bash
python3 scripts/build_pages.py --out dist --from-db data/hk_transport.db
```

## 執行自動化測試
```bash
python3 -m unittest discover -s tests -v
```
