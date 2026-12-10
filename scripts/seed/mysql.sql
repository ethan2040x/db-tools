SET NAMES utf8mb4;
USE shop;

CREATE TABLE users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL COMMENT '用户名',
  email VARCHAR(120) NOT NULL UNIQUE,
  city VARCHAR(30) COMMENT '所在城市',
  level TINYINT NOT NULL DEFAULT 1 COMMENT '会员等级 1-5',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '注册时间'
) COMMENT='用户表';

CREATE TABLE products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL COMMENT '商品名',
  category VARCHAR(30) NOT NULL COMMENT '类目',
  price DECIMAL(10,2) NOT NULL COMMENT '单价（元）',
  stock INT NOT NULL DEFAULT 0 COMMENT '库存',
  KEY idx_category (category)
) COMMENT='商品表';

CREATE TABLE orders (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  status ENUM('pending','paid','shipped','completed','cancelled') NOT NULL DEFAULT 'pending' COMMENT '订单状态',
  total_amount DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT '订单总额（元）',
  created_at DATETIME NOT NULL COMMENT '下单时间',
  KEY idx_user (user_id),
  KEY idx_created (created_at),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id)
) COMMENT='订单表';

CREATE TABLE order_items (
  order_id BIGINT UNSIGNED NOT NULL,
  product_id INT NOT NULL,
  quantity INT NOT NULL COMMENT '数量',
  unit_price DECIMAL(10,2) NOT NULL COMMENT '成交单价',
  PRIMARY KEY (order_id, product_id),
  CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES orders(id),
  CONSTRAINT fk_items_product FOREIGN KEY (product_id) REFERENCES products(id)
) COMMENT='订单明细';

CREATE TABLE app_logs (
  ts DATETIME NOT NULL,
  level VARCHAR(10) NOT NULL,
  message TEXT
) COMMENT='无主键的日志表（只读浏览）';

SET SESSION cte_max_recursion_depth = 10000;

INSERT INTO users (name, email, city, level, created_at)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 200)
SELECT CONCAT('用户', n), CONCAT('user', n, '@example.com'),
       ELT(1 + n % 6, '北京', '上海', '广州', '深圳', '杭州', '成都'),
       1 + n % 5, TIMESTAMP('2026-01-01') + INTERVAL n * 29 HOUR
FROM seq;

INSERT INTO products (name, category, price, stock)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 50)
SELECT CONCAT(ELT(1 + n % 5, '手机', '耳机', '键盘', '显示器', '背包'), ' ', n, '号'),
       ELT(1 + n % 5, '数码', '数码', '外设', '外设', '箱包'),
       ROUND(49 + (n * 37) % 3000, 2), (n * 13) % 500
FROM seq;

INSERT INTO orders (user_id, status, created_at)
WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1000)
SELECT 1 + (n * 7) % 200,
       ELT(1 + n % 5, 'pending', 'paid', 'shipped', 'completed', 'cancelled'),
       TIMESTAMP('2026-06-01') + INTERVAL n * 4 HOUR
FROM seq;

INSERT INTO order_items (order_id, product_id, quantity, unit_price)
SELECT o.id, 1 + (o.id * 3 + k.k) % 50, 1 + (o.id + k.k) % 3, p.price
FROM orders o
JOIN (SELECT 0 AS k UNION ALL SELECT 1) k ON k.k = 0 OR o.id % 2 = 0
JOIN products p ON p.id = 1 + (o.id * 3 + k.k) % 50;

UPDATE orders o
JOIN (SELECT order_id, SUM(quantity * unit_price) AS s FROM order_items GROUP BY order_id) t ON t.order_id = o.id
SET o.total_amount = t.s;

INSERT INTO app_logs VALUES
  ('2026-12-01 10:00:00', 'INFO', '服务启动'),
  ('2026-12-01 10:05:00', 'WARN', '慢查询 1200ms'),
  ('2026-12-01 10:06:00', 'ERROR', '支付回调超时');

CREATE VIEW v_user_order_stats AS
SELECT u.id AS user_id, u.name, COUNT(o.id) AS order_count, COALESCE(SUM(o.total_amount), 0) AS total_spent
FROM users u LEFT JOIN orders o ON o.user_id = u.id AND o.status <> 'cancelled'
GROUP BY u.id, u.name;

CREATE DATABASE IF NOT EXISTS analytics;
CREATE TABLE analytics.daily_visits (day DATE PRIMARY KEY, pv INT NOT NULL, uv INT NOT NULL) COMMENT='每日访问量';
INSERT INTO analytics.daily_visits VALUES ('2026-12-01', 12034, 3201), ('2026-12-02', 13980, 3570), ('2026-12-03', 11872, 3015);
