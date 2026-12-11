# Bàn giao — việc cần sửa tiếp (11/12/2026)

Hai lỗi giao diện ở màn **Dự án & timeline**, cùng vài việc còn mở từ đợt rà soát. Bản sửa gom phiên Codex (`ingest.rs`, SPEC §4.3) đã nằm trong commit này.

---

## 1. Cột Chi tiết đã ẩn mà bấm một dòng vẫn bật lại

> **Đã sửa** (nhánh `fix/detail-pane-and-short-hash`): `SelectFn` với `{ reveal }` trong `shared.ts`; chốt theo đề xuất bên dưới cho cả hai chỗ xung đột nháy đúp; SPEC §5.3 và §9 đã cập nhật.

**Hiện tại.** `select()` trong `src/views/projects/ProjectsView.tsx` (dòng ~71) luôn gọi `panels.right.show()`:

```ts
const select = (value: Selection) => {
  setSel(value);
  if (value) panels.right.show();
};
```

Người dùng chủ động ẩn cột Chi tiết (nút ×, kéo về 0, phím Home). Nhưng chỉ cần bấm một dòng thao tác hoặc phiên là cột hiện lại. Muốn xem lướt timeline trên màn hình rộng thì cột cứ bật lên liên tục.

**Cần làm.**

| Cột Chi tiết | Bấm 1 lần | Nháy đúp | Enter / Space |
|---|---|---|---|
| Đang hiện | Chọn dòng, cột hiện thông tin của dòng đó (như cũ) | Như bấm 1 lần, kèm hành vi riêng của dòng (xem bên dưới) | Chọn dòng |
| Đã ẩn (dock thu gọn hoặc overlay đóng) | Chỉ chọn và tô sáng dòng, **không** mở cột | Chọn dòng và mở cột | Chọn dòng và mở cột (bàn phím không nháy đúp được) |

Gợi ý cách làm:
- Tách `select(value)` thành `select(value, { reveal })`. Bấm 1 lần thì `reveal = false`; nháy đúp và Enter thì `reveal = true`.
- Chỉ gọi `panels.right.show()` khi `reveal` là true. Khi cột đang hiện thì không cần gọi `show()`, vì cột tự đổi nội dung theo `sel`.
- Selection vẫn giữ khi cột ẩn: mở lại bằng nút trên toolbar thì thấy ngay dòng đang chọn.
- Áp dụng cho mọi nơi đang truyền `setSel={select}`, gồm:
  - `ProjectDetail.tsx`: dòng phiên, dòng thao tác;
  - `EventTable.tsx`: tab Hoạt động ở Tất cả dự án, tab Timeline;
  - `AllProjects.tsx`.

  Riêng `EventTable` trong "Lịch sử file" của `DetailPane.tsx` chạy khi cột đang hiện, nên không bị ảnh hưởng.

**Xung đột nháy đúp cần chốt khi sửa.** Hiện có hai chỗ đã dùng nháy đúp cho việc khác:
1. **Dòng phiên** (`ProjectDetail.tsx` ~dòng 170): nháy đúp thì mở/thu gọn phiên. Đề xuất: nháy đúp chỉ dùng để mở Chi tiết; mở/thu gọn phiên dùng nút mũi tên (chevron) và phím ←/→ như đã có.
2. **Dòng thao tác ở "Tất cả dự án"** (`EventTable.tsx` ~dòng 60): nháy đúp thì nhảy sang dự án. Đề xuất: nháy đúp mở Chi tiết như mọi nơi. Thêm nút/link "Mở dự án" trong cột Chi tiết của thao tác để thay việc nhảy sang dự án.

**Kiểm tra khi xong.**
- Ẩn cột, bấm 1 lần vào nhiều dòng: cột không hiện, dòng vẫn được tô sáng.
- Nháy đúp hoặc Enter: cột hiện đúng dòng đó.
- Cột đang hiện: bấm 1 lần đổi nội dung ngay.
- Cửa sổ hẹp (< 1360px, Chi tiết ở dạng overlay) cũng theo đúng bảng trên.
- Cập nhật mục "bố cục cửa sổ hẹp" ở SPEC §9, vì hiện đang ghi "chọn thao tác/phiên mở Chi tiết cả khi cửa sổ hẹp".

---

## 2. Mã commit hiện đủ 40 ký tự

> **Đã sửa** (nhánh `fix/detail-pane-and-short-hash`): `shortHash` trong `src/format.ts`, nút “Sao chép” ở cột Chi tiết; DB và bản xuất không đổi.

**Hiện tại.**
- `DetailPane.tsx` ~dòng 171 in nguyên `session.commit_hash`.
- Dòng phiên trong `ProjectDetail.tsx` ~dòng 219 cũng in nguyên hash, trong ô rộng 96px nên tràn.
- Dữ liệu thật đang lẫn hai kiểu: phiên #50 lưu đủ 40 ký tự (`0476b84b7457…`), phiên #52 lưu 7 ký tự (`0476b84`).

**Cần làm.**
- Thêm hàm `shortHash(h) = h.slice(0, 7)` vào `src/format.ts`. Dùng nó ở dòng phiên, cột Chi tiết, nút "Dùng gợi ý …" và mọi chỗ khác hiện hash.
- Hash đầy đủ đặt ở `title` (tooltip). Trong cột Chi tiết thêm nút nhỏ "Sao chép" để chép hash đầy đủ (`navigator.clipboard.writeText`).
- **Không** cắt hash khi lưu: DB và bản xuất MD/CSV/JSON giữ nguyên giá trị agent gửi lên, để tra lại bằng `git show` vẫn đúng.

**Kiểm tra khi xong.**
- Phiên #50 hiện `✓ 0476b84`; rê chuột thì thấy đủ 40 ký tự.
- Nút "Sao chép" chép đúng hash đầy đủ.
- Dòng phiên không tràn ở cửa sổ hẹp.

---

## 3. Việc còn mở từ đợt rà soát (ưu tiên thấp hơn)

- **Hook Claude Code chưa ghi được dữ liệu thật nào.** DB chỉ có phiên mẫu và phiên giả lập. Thử bằng cách mở một phiên Claude Code mới ngay trong thư mục `agent-timeline` (để nạp `.claude/settings.json`), sửa một file, rồi xem timeline.
- **`codex-hook` chỉ ghi chữ "Error" vào `hook.log`** (`mcp/agent-timeline-mcp.mjs`, chế độ `codex-hook`), nên không chẩn đoán được. Nên ghi thêm `e.message` (cắt ngắn, không kèm nội dung file).
- **Thao tác gửi lúc app đang tắt bị mất.** Hook luôn thoát 0 và không có hàng đợi gửi lại. Có thể thêm hàng đợi file tạm trong bridge, hoặc dựa vào "chạy cùng Windows / khay hệ thống" (P7).
- **Phiên #46 cũ** vẫn tách khỏi #47 và #49, vì bản sửa gom phiên chỉ áp dụng cho thao tác ghi từ nay. Không cần sửa dữ liệu cũ, trừ khi muốn timeline cũ gọn lại.
- **"Lưu nội dung diff" đang bật** trong DB dev (bật từ lúc test P5). Tắt ở màn Kết nối MCP nếu không cần.
