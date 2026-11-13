-- User-requested demonstration catalog. Stable IDs make the migration safe to
-- reason about across environments and keep existing redemption references valid.
INSERT INTO shop_products (id, name, brand, price_points, image_url, description, category, is_available, sort_order)
VALUES
  ('10000000-0000-4000-8000-000000000001', '아이스 아메리카노', '카페 메뉴', 2000, '/shop/iced-americano.jpg', '깔끔하고 시원한 데일리 커피 한 잔', '카페', true, 10),
  ('10000000-0000-4000-8000-000000000002', '카페 라떼', '카페 메뉴', 2600, '/shop/cafe-latte.jpg', '부드러운 우유와 에스프레소가 어우러진 라떼', '카페', true, 20),
  ('10000000-0000-4000-8000-000000000003', '버터 크루아상', '카페 베이커리', 1800, '/shop/croissant.jpg', '겹겹이 바삭한 버터 풍미의 크루아상', '카페', true, 30),
  ('10000000-0000-4000-8000-000000000004', '바삭 감자칩', '편의점 간식', 1200, '/shop/potato-chips.jpg', '가볍게 즐기는 바삭한 감자칩 한 봉지', '편의점 과자', true, 40),
  ('10000000-0000-4000-8000-000000000005', '화이트 초콜릿', '편의점 간식', 1500, '/shop/chocolate.jpg', '달콤한 휴식을 채워주는 초콜릿', '편의점 과자', true, 50),
  ('10000000-0000-4000-8000-000000000006', '탄산음료 350mL', '편의점 음료', 1000, '/shop/soda.jpg', '톡 쏘는 청량함을 즐기는 캔 음료', '음료', true, 60),
  ('10000000-0000-4000-8000-000000000007', '오렌지 주스', '편의점 음료', 2000, '/shop/orange-juice.jpg', '상큼하게 기분을 깨우는 오렌지 주스', '음료', true, 70),
  ('10000000-0000-4000-8000-000000000008', '모바일 상품권 5,000원', '모바일 상품권', 5000, '/shop/gift-card.jpg', '원하는 순간 기분 좋게 사용하는 모바일 상품권', '상품권', true, 80)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  brand = EXCLUDED.brand,
  price_points = EXCLUDED.price_points,
  image_url = EXCLUDED.image_url,
  description = EXCLUDED.description,
  category = EXCLUDED.category,
  is_available = EXCLUDED.is_available,
  sort_order = EXCLUDED.sort_order,
  updated_at = now();
