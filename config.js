/*
 * config.js : CHỈ CẦN SỬA FILE NÀY để nối dashboard với trạm đo của nhóm.
 *
 * Cách dashboard chọn nguồn dữ liệu khi source là 'auto':
 *   1. Có channelId          -> đọc từ ThingSpeak.
 *   2. Không có channelId, trang đang được mở qua máy chủ thử (node tools/server.js)
 *                            -> đọc từ máy chủ thử trên máy này.
 *   3. Còn lại (ví dụ bấm đúp mở thẳng file index.html)
 *                            -> chạy dữ liệu mẫu, là số giả do trình duyệt tự sinh.
 */
window.DASHBOARD_CONFIG = {
  // Tên hiện ở đầu trang. Ví dụ: 'Trạm đo phòng 2B11'.
  stationName: 'Trạm đo không khí và tiếng ồn',

  // 'auto' | 'thingspeak' | 'local' | 'sample'
  source: 'auto',

  // Channel ID của kênh ThingSpeak (dãy số ở trang kênh). Ví dụ: '2901234'. Để trống nếu chưa tạo kênh.
  channelId: '3631779',

  // Chỉ điền khi kênh để riêng tư (Private). Đây là READ API Key, chỉ cho đọc.
  // Ai mở được trang này cũng xem được key, nên TUYỆT ĐỐI KHÔNG dán Write API Key vào đây.
  // Cách gọn hơn: vào ThingSpeak, thẻ Sharing, chọn "Share channel view with everyone" rồi để trống dòng này.
  readApiKey: '',

  // Địa chỉ máy chủ thử, ví dụ 'http://192.168.1.10:8080'. Để trống = cùng địa chỉ với trang đang mở.
  server: '',

  // Bao nhiêu giây thì hỏi dữ liệu mới một lần. ThingSpeak miễn phí nhận tối đa 15 giây một bản ghi.
  refreshSeconds: 15,

  // Nơi đặt trạm, dùng cho dòng tiếng ồn trong bảng "So với quy chuẩn" (QCVN 26:2025/BNNMT, Bảng 3):
  //   'ABC' = trường học, bệnh viện, cơ quan, nhà ở, khách sạn
  //   'DE'  = chợ, cửa hàng, công viên, nhà ga, khu sản xuất
  noiseZone: 'ABC',

  // Ngưỡng cảnh báo. null = dùng ngưỡng mặc định, trùng với firmware/de_tai_3/config.h.
  // Nếu sửa ngưỡng trong config.h thì sửa ở đây cho khớp, ví dụ:
  // thresholds: {
  //   dust:  { warn: 45,   danger: 80,   hyst: 5 },
  //   co:    { warn: 9,    danger: 26,   hyst: 1 },
  //   co2:   { warn: 1000, danger: 2000, hyst: 100 },
  //   noise: { warn: 70,   danger: 85,   hyst: 2 }
  // }
  thresholds: null
};
