# 第三方與出處說明

- **RT-Thread**（https://github.com/RT-Thread/rt-thread），Apache License 2.0。
  本專案沒有收錄 RT-Thread 的原始碼；`js/firmware.js` 依照 RT-Thread 3.1.2 公開原始碼中 FinSH/msh 指令
  （`list_thread`、`list_sem`、`list_timer`…）的輸出格式與開機標誌，用 JavaScript 重新實作，以便與真韌體的序列埠輸出比對。
  "RT-Thread" 是 RT-Thread 開發團隊的名稱，本專案與其無隸屬關係。
- **Paho MQTT（RT-Thread 套件版）／OneNET 套件**：模擬器重現它們在序列埠上的記錄文字與 MQTT 行為（keepalive 30 秒、
  每 20 秒 PINGREQ、斷線 5 秒重連、`$dp` type 3 資料點格式）。沒有收錄其原始碼。
- **MQTT 3.1.1**：封包編碼依 OASIS 標準自行實作。
- `data/renode-trace.json`：在 Renode 虛擬開發板上執行韌體時錄下的輸出（序列埠文字、MQTT 封包、馬達與蜂鳴器狀態），
  已移除範例帳號的識別碼與密碼。
- 裝置行為對照一本嵌入式物聯網教科書第 10、11 章範例的執行結果；本站沒有收錄書中的文字、圖片或程式碼。
