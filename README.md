# Sunseed

Chrome 影片下載擴充功能：打開有影片的網頁，選畫質，按下載。

**[下載最新版](https://github.com/a892842486/sunseed/releases/latest)**

![打開擴充功能、選擇畫質並下載影片](docs/demo.webp)

## 功能

- 下載 MP4、WebM 影片
- 下載 HLS、DASH 串流，自動合併影音並存成 MP4
- 支援 HLS AES-128 加密串流
- 選擇畫質，下載前先看預估大小
- 同時下載多部影片

## 安裝

1. 從[最新版本](https://github.com/a892842486/sunseed/releases/latest)下載 ZIP 並解壓縮。
2. 在 Chrome 網址列輸入 `chrome://extensions/`。
3. 打開右上角的「開發人員模式」。
4. 按「載入未封裝項目」，選擇剛解壓縮的資料夾。

之後在有影片的網頁，按 Chrome 工具列上的 Sunseed 圖示就能使用。

## 使用聲明

- 只能下載你有權存取及保存的內容，並請遵守著作權法規與網站條款。
- 不支援破解受 DRM 保護的內容。

## 技術

TypeScript、Chrome Extension Manifest V3。由作者提出需求與測試，Claude 撰寫程式。
