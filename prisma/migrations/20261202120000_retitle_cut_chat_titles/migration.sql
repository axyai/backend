-- Chats whose title was stored cut short with an ellipsis take their first question's whole first line instead, as titles are now written (frontend lib/axya/ChatHandoff.ts titleFromMessage, backend src/chats/chats.service.ts's fallback): the lists clip a title to their own width, so a cut and its dots are never stored. Two cuts were stored: the frontend's (near 48 letters, back to a word, then "…") and the backend's fallback (50 letters, then "..."). A title changes only when, without its dots, it is the start of the chat's own first question with its spaces collapsed, and that question is longer; a title someone wrote or a model gave is left alone.
WITH first_question AS (
  SELECT DISTINCT ON (chat_id) chat_id, content
  FROM "Message"
  WHERE role = 'user'
  ORDER BY chat_id, created_at ASC
),
whole AS (
  SELECT chat_id, btrim(regexp_replace(content, '\s+', ' ', 'g')) AS line
  FROM first_question
),
cut AS (
  SELECT c.id, w.line, btrim(regexp_replace(c.title, '(\.\.\.|…)$', '')) AS stem
  FROM "Chat" AS c
  JOIN whole AS w ON w.chat_id = c.id
  WHERE c.title ~ '(\.\.\.|…)$'
)
UPDATE "Chat" AS c
SET title = CASE
  WHEN char_length(cut.line) > 200 THEN regexp_replace(left(cut.line, 200), '\s+\S*$', '')
  ELSE cut.line
END
FROM cut
WHERE cut.id = c.id
  AND char_length(cut.stem) > 0
  AND char_length(cut.line) > char_length(cut.stem)
  AND left(cut.line, char_length(cut.stem)) = cut.stem;
