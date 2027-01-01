ALTER TABLE `messages` ADD `work_json` text CONSTRAINT "messages_work_json" CHECK("messages"."work_json" is null or json_valid("messages"."work_json"));
