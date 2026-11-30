-- Fixed route pricing, from the printed rate sheet.
--
-- Replaces the metered base-fare model for the routes we actually sell. A
-- journey between a Zurich origin (the airport or the city) and any priced
-- location has a flat price per vehicle class, in either direction. Anything
-- else falls through to the distance bands below, and failing that to a
-- manual quote.
--
-- Vehicle ids map to the classes on the rate sheet through vehicle_categories:
--   1 Toyota Prius   -> Comfort
--   2 E-Class        -> Business
--   3 S-Class        -> Premium
--   4 V-Class        -> Executive
--
-- Additive only: nothing here drops or empties an existing table.

/* ------------------------------------------------------------ locations */

CREATE TABLE IF NOT EXISTS `booking_locations` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(120) NOT NULL,
  `postcode` VARCHAR(20) NULL,
  `country` CHAR(2) NOT NULL DEFAULT 'CH',
  `lat` DECIMAL(10,7) NULL,
  `lng` DECIMAL(10,7) NULL,
  -- A Zurich end of a route. Both ends of a booking being origins is still a
  -- valid journey (airport to city), so this is a flag, not a separate table.
  `is_origin` TINYINT(1) NOT NULL DEFAULT 0,
  `sort_order` INT NOT NULL DEFAULT 0,
  `is_enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_booking_location_name` (`name`),
  KEY `idx_booking_location_enabled` (`is_enabled`, `sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

/* --------------------------------------------------------- route prices */

CREATE TABLE IF NOT EXISTS `route_prices` (
  `location_id` INT UNSIGNED NOT NULL,
  `vehicle_id` INT UNSIGNED NOT NULL,
  `price` DECIMAL(10,2) NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`location_id`, `vehicle_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

/* -------------------------------------------------------- distance bands */

CREATE TABLE IF NOT EXISTS `distance_bands` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `from_km` DECIMAL(7,2) NOT NULL,
  -- NULL means "and everything above".
  `to_km` DECIMAL(7,2) NULL,
  `vehicle_id` INT UNSIGNED NOT NULL,
  `mode` ENUM('flat','per_km') NOT NULL,
  -- per_km only
  `rate` DECIMAL(10,2) NULL,
  -- flat only: charge whatever this location's price is for this vehicle
  `reference_location_id` INT UNSIGNED NULL,
  `sort_order` INT NOT NULL DEFAULT 0,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_band_vehicle` (`from_km`, `vehicle_id`),
  KEY `idx_band_order` (`sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

/* ------------------------------------------- which route a booking used */

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bookings'
               AND COLUMN_NAME = 'route_location_id');
SET @sql := IF(@col = 0,
  'ALTER TABLE `bookings` ADD COLUMN `route_location_id` INT UNSIGNED NULL AFTER `dropoff_lng`',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

/* ------------------------------------------------------------- the list */

INSERT INTO `booking_locations` (`id`,`name`,`postcode`,`country`,`is_origin`,`sort_order`) VALUES
  ( 1,'Zurich Airport','8058','CH',1, 1),
  ( 2,'Zurich City','8001','CH',1, 2),
  ( 3,'Wallisellen','8304','CH',0, 3),
  ( 4,'Winterthur','8400','CH',0, 4),
  ( 5,'Regensdorf','8105','CH',0, 5),
  ( 6,'Dubendorf','8600','CH',0, 6),
  ( 7,'Geneva',NULL,'CH',0, 7),
  ( 8,'Basel',NULL,'CH',0, 8),
  ( 9,'Baden','5400','CH',0, 9),
  (10,'Bern','3000','CH',0,10),
  (11,'Engelberg','6390','CH',0,11),
  (12,'Gstaad','3780','CH',0,12),
  (13,'Grindelwald','3818','CH',0,13),
  (14,'Burgenstock','6363','CH',0,14),
  (15,'Chur','7000','CH',0,15),
  (16,'Davos',NULL,'CH',0,16),
  (17,'Rapperswil','8640','CH',0,17),
  (18,'St. Moritz','7500','CH',0,18),
  (19,'Schaffhausen','8200','CH',0,19),
  (20,'Lugano','6900','CH',0,20),
  (21,'Milan',NULL,'IT',0,21),
  (22,'Montreux','1820','CH',0,22),
  (23,'Interlaken','3800','CH',0,23),
  (24,'Konstanz',NULL,'DE',0,24),
  (25,'Luzern','6004','CH',0,25),
  (26,'Lauterbrunnen','3822','CH',0,26),
  (27,'Liechtenstein','9494','LI',0,27),
  (28,'Lausanne','1003','CH',0,28),
  (29,'Stuttgart',NULL,'DE',0,29),
  (30,'Zug','6300','CH',0,30)
ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);

/* ----------------------------------------------------------- the prices
   Columns are vehicle 1 Comfort, 2 Business, 3 Premium, 4 Executive, exactly
   as the rate sheet prints them. Liechtenstein's Executive price is lower
   than its Comfort price; that is what the sheet says and it is entered as
   written. */

INSERT INTO `route_prices` (`location_id`,`vehicle_id`,`price`) VALUES
  ( 2,1,  65),( 2,2,  75),( 2,3, 110),( 2,4,  90),  -- Zurich City
  ( 3,1,  65),( 3,2,  75),( 3,3, 110),( 3,4,  90),  -- Wallisellen
  ( 4,1, 100),( 4,2, 110),( 4,3, 150),( 4,4, 140),  -- Winterthur
  ( 5,1,  70),( 5,2,  85),( 5,3, 120),( 5,4, 120),  -- Regensdorf
  ( 6,1,  65),( 6,2,  85),( 6,3, 120),( 6,4, 110),  -- Dubendorf
  ( 7,1, 650),( 7,2, 700),( 7,3, 980),( 7,4, 890),  -- Geneva
  ( 8,1, 240),( 8,2, 280),( 8,3, 400),( 8,4, 360),  -- Basel
  ( 9,1, 105),( 9,2, 115),( 9,3, 145),( 9,4, 140),  -- Baden
  (10,1, 310),(10,2, 330),(10,3, 560),(10,4, 490),  -- Bern
  (11,1, 280),(11,2, 320),(11,3, 450),(11,4, 370),  -- Engelberg
  (12,1, 460),(12,2, 530),(12,3, 900),(12,4, 720),  -- Gstaad
  (13,1, 380),(13,2, 430),(13,3, 600),(13,4, 640),  -- Grindelwald
  (14,1, 195),(14,2, 225),(14,3, 370),(14,4, 295),  -- Burgenstock
  (15,1, 330),(15,2, 370),(15,3, 540),(15,4, 390),  -- Chur
  (16,1, 360),(16,2, 420),(16,3, 590),(16,4, 490),  -- Davos
  (17,1, 120),(17,2, 140),(17,3, 200),(17,4, 190),  -- Rapperswil
  (18,1, 460),(18,2, 530),(18,3, 900),(18,4, 750),  -- St. Moritz
  (19,1, 130),(19,2, 160),(19,3, 230),(19,4, 200),  -- Schaffhausen
  (20,1, 480),(20,2, 560),(20,3, 890),(20,4, 850),  -- Lugano
  (21,1, 730),(21,2, 810),(21,3,1140),(21,4,1040),  -- Milan
  (22,1, 460),(22,2, 510),(22,3, 860),(22,4, 710),  -- Montreux
  (23,1, 330),(23,2, 390),(23,3, 640),(23,4, 580),  -- Interlaken
  (24,1, 180),(24,2, 210),(24,3, 300),(24,4, 280),  -- Konstanz
  (25,1, 160),(25,2, 190),(25,3, 300),(25,4, 270),  -- Luzern
  (26,1, 360),(26,2, 420),(26,3, 600),(26,4, 660),  -- Lauterbrunnen
  (27,1, 300),(27,2, 330),(27,3, 490),(27,4, 240),  -- Liechtenstein
  (28,1, 540),(28,2, 595),(28,3, 980),(28,4, 810),  -- Lausanne
  (29,1, 410),(29,2, 500),(29,3, 810),(29,4, 690),  -- Stuttgart
  (30,1, 130),(30,2, 160),(30,3, 230),(30,4, 200)   -- Zug
ON DUPLICATE KEY UPDATE `price` = VALUES(`price`);

/* ------------------------------------------------------------- the bands
   The first three charge a named route's price rather than a rate: a journey
   under 16 km costs what Zurich City costs, 16-30 km what Winterthur costs,
   30-50 km what Zug costs. */

INSERT INTO `distance_bands` (`from_km`,`to_km`,`vehicle_id`,`mode`,`rate`,`reference_location_id`,`sort_order`) VALUES
  (  0,  16,1,'flat',NULL, 2,1),(  0,  16,2,'flat',NULL, 2,1),(  0,  16,3,'flat',NULL, 2,1),(  0,  16,4,'flat',NULL, 2,1),
  ( 16,  30,1,'flat',NULL, 4,2),( 16,  30,2,'flat',NULL, 4,2),( 16,  30,3,'flat',NULL, 4,2),( 16,  30,4,'flat',NULL, 4,2),
  ( 30,  50,1,'flat',NULL,30,3),( 30,  50,2,'flat',NULL,30,3),( 30,  50,3,'flat',NULL,30,3),( 30,  50,4,'flat',NULL,30,3),
  ( 50, 100,1,'per_km',2.80,NULL,4),( 50, 100,2,'per_km',3.70,NULL,4),( 50, 100,3,'per_km',4.50,NULL,4),( 50, 100,4,'per_km',3.80,NULL,4),
  (100,NULL,1,'per_km',2.70,NULL,5),(100,NULL,2,'per_km',3.50,NULL,5),(100,NULL,3,'per_km',4.50,NULL,5),(100,NULL,4,'per_km',3.60,NULL,5)
ON DUPLICATE KEY UPDATE
  `to_km` = VALUES(`to_km`), `mode` = VALUES(`mode`), `rate` = VALUES(`rate`),
  `reference_location_id` = VALUES(`reference_location_id`), `sort_order` = VALUES(`sort_order`);
