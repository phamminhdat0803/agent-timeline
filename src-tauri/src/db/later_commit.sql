-- Commit (mã đầy đủ) mà các thay đổi của phiên đã được gộp vào sau khi phiên kết thúc,
-- do app tự dò từ git (SPEC §4.5). Khác `commit_hash`: mã agent tự báo hoặc người dùng gắn.
ALTER TABLE sessions ADD COLUMN later_commit TEXT;
