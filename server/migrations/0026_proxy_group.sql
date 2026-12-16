-- 代理所属的分组（订阅导入 / 粘贴导入），桌面端按它把节点归组显示，
-- 同名节点靠分组名区分。两列都可空：旧数据与手动添加的代理读作「未分组」。
--
-- 只存稳定标识和显示名，都是明文；订阅地址里带 token，留在导入它的那台电脑上，
-- 不上服务端。旧客户端编辑代理时不发这两个字段，服务端按「保持原值」处理。

ALTER TABLE proxies ADD COLUMN IF NOT EXISTS group_id text;
ALTER TABLE proxies ADD COLUMN IF NOT EXISTS group_name text;
