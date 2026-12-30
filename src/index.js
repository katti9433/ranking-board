// URLのパスを見て、ランキング取得かスコア送信かを振り分けます。
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ルートにアクセスされたらランキングを返します。
    if (url.pathname === "/") {
      return getRanking(env);
    }

    // token付きURLにアクセスされたらランキング登録処理をします。
    if (url.pathname === "/submit-token") {
      return submitToken(url, env);
    }

    // 用意していないURLにアクセスされた場合です。
    return json({
      ok: false,
      error: "not found"
    }, 404);
  }
};

// Unity側とCloudflare側で同じ値にしてください。
// これが違うとtokenを復号・検証できません。
const SECRET = "K_world_W"; // 好きな暗号キー(例：ANGOU_KEY)

const boardNames = [
  "Level",
  "Endless",
  "Speedrun_Normal",
  "Speedrun_Hard",
  "Speedrun_Nightmare",
  "Kill_Class1",
  "Kill_Class2",
  "Kill_Class3",
  "Kill_Class4",
  "Kill_Class5",
  "Kill_Class6",
];

function getJapanWeek() {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const days = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0,10);
}
  
// tokenを受け取って、復号・検証・D1保存まで行う処理です。
async function submitToken(url, env) {
  try {
    // scoresテーブルがなければ作成します。
    await createTableIfNeeded(env);

    // URLの ?token=... 部分を取得します。
    const token =
      url.searchParams.get("token");

    // tokenが無い場合は登録できません。
    if (!token) {
      return json({
        ok: false,
        error: "token missing"
      }, 400);
    }

    // Unity側で暗号化したtokenを復号します。
    const payload =
      decrypt(token);

    // 復号した文字列から、名前・スコア・日時・署名を取り出します。
    const parsed =
      parsePayload(payload);

    // 形式が壊れている場合は無効です。
    if (!parsed) {
      return json({
        ok: false,
        error: "invalid payload"
      }, 400);
    }

    // サーバー側でも同じ署名を作り直します。Prepare "body" content to rebuild the "Key" for checking.
    const body = payload.slice(11);
    const expectedSignature = createSignature(body);

    // Unity側で作った署名と一致しなければ改ざん扱いにします。
    if (expectedSignature !== parsed.signature) {
      return json({
        ok: false,
        error: "signature invalid"
      }, 400);
    }

    for (const row of parsed.records) {
      const members = decodeMembers(row.namesHex);
      if (members === null || members.length === 0 ||
          new Set(members).size !== members.length) {

        return json({
          ok:false,
          error: "invalid members"
        },400);
      }

      row.teamKey = JSON.stringify(members.sort());
    }
      
    // Check week Time
    const currentWeek = getJapanWeek();
    const writes = [];
    for (const row of parsed.records) {
      const board = boardNames[row.boardId];
      const isSpeedrun = board.startsWith("Speedrun_");
      if (isSpeedrun && parsed.week !== currentWeek) continue;
      if (board.startsWith("Kill_") && row.score === 0) continue;
      const week = isSpeedrun ? currentWeek : "Permanent";
      const better = isSpeedrun ? "<" : ">";
      const stmt = env.DB.prepare(`
        INSERT INTO leaderboard_scores
          (leaderboard, week, members, score)
        VALUES (?,?,?,?)
        ON CONFLICT (leaderboard, week, members)
        DO UPDATE SET
          score = excluded.score,
          created_at = CURRENT_TIMESTAMP
        WHERE excluded.score ${better} leaderboard_scores.score
    `).bind(board, week, row.teamKey, row.score);
    writes.push(stmt);
  }
  if (writes.length > 0) {
    await env.DB.batch(writes);
  }
    
  return getRanking(env);
  
  } catch (e) {
    // 予期しないエラーが起きた時の返答です。
    return json({
      ok: false,
      error: e.toString()
    }, 500);
  }
}

// Unity側でXOR暗号化 + Hex化したtokenを復号します。
function decrypt(hex) {
  let result = "";

  // 2文字ずつHexを数値に戻します。
  for (let i = 0; i < hex.length; i += 2) {
    const value =
      parseInt(
        hex.substring(i, i + 2),
        16
      );

    // Unity側と同じキー文字を取り出します。
    const secretChar =
      SECRET.charCodeAt(
        (i / 2) % SECRET.length
      );

    // XORで元の文字に戻します。
    result +=
      String.fromCharCode(
        value ^ secretChar
      );
  }

  return result;
}

// Turn to name text
function decodeName(hex) {
  if (hex.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(hex)) {
    return null;
  }

  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16 );
  }
    
  try {
    const name = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    
    return name.trim() === "" ? null : name;
  } catch {
    return null;
  }
}

function decodeMembers(text) {
  if (text === "") return [];
  const names = text.split(",").map(decodeName);
  return names.includes(null) ? null : names;
}

// 復号したpayloadからデータを取り出します。
// 形式: 名前長3桁 + 名前 + スコア8桁 + 時刻12桁 + 署名10桁
function parsePayload(payload) {
  const data = payload.split("/");
  const classCount = 6;
  if (data.length !== 12 + classCount) {
    return null;
  }
  if (!/^[0-9]{10}$/.test(data[0])) {
    return null;
  }
  if (!data[1] || data[1].includes(",") || data[1].length > 999) {
    return null;
  }
  const pairs = data.slice(1,11);
  for (let i = 12; i < data.length; i++) {
    pairs.push(data[1], data[i]);
  }
  const records = [];
  for (let i= 0; i < pairs.length; i += 2) {
    const boardId = i / 2;
    const namesHex = pairs[i];
    const scoreText = pairs[i + 1];
    if (!/^[0-9]+$/.test(scoreText)) {
      return null;
    }
    const score = Number(scoreText);
    if (!Number.isSafeInteger(score)) {
      return null;
    }
    if (boardId >= 1 && boardId <= 4 && score === 0) {
      continue;
    }
    if (namesHex === "") {
      return null;
    }
    records.push({
      boardId,
      namesHex,
      score
    });
  }

  return {
    signature: Number(data[0]),
    week: data[11],
    records
  };
    }

// Unity側と同じ計算で署名を作ります。(Unity same key build logic)
// scoreやnameが改ざんされると、この値が一致しなくなります。
function createSignature(body) {
  let value = 173 | 0;

  for (let i = 0; i < body.length; i++) {
    value = ((value * 31) + body.charCodeAt(i)) | 0;
  }

  for (let i = 0; i < SECRET.length; i++) {
    value = ((value * 13) + SECRET.charCodeAt(i)) | 0;
  }

  if (value < 0) {
    value = -value;
  }

  return value % 1000000000;
}

// ランキングをD1から取得します。
async function getRanking(env) {
  await createTableIfNeeded(env);

  const currentWeek = getJapanWeek();
  const reads = [];

  for (const board of boardNames) {
    const isSpeedrun = board.startsWith("Speedrun_");
    const week = isSpeedrun ? currentWeek : "Permanent";
    const direction = isSpeedrun ? "ASC" : "DESC";
    const stmt = env.DB.prepare(`
      SELECT
        members,
        score
      FROM leaderboard_scores
      WHERE leaderboard = ? AND week = ?
      ORDER BY
        score ${direction},
        created_at ASC, members ASC
      LIMIT 20
    `).bind(board, week);
    reads.push(stmt);
}
const results = await env.DB.batch(reads);
const ranking = [];
for (const result of results) {
  const rows = result.results;
  for (const row of rows) {
    row.members = JSON.parse(row.members);
  }
  ranking.push(rows);
}
  return json({
    ok: true,
    week: currentWeek,
    ranking: ranking
  });
}

// D1にscoresテーブルを作成します。
// 既に存在する場合は何もしません。
async function createTableIfNeeded(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS leaderboard_scores (
      leaderboard TEXT NOT NULL,
      members TEXT NOT NULL,
      score Integer NOT NULL CHECK (score >= 0),
      week TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      PRIMARY KEY (leaderboard, week, members)
    )
  `).run();
}

// JSONを返すための共通関数です。
function json(data, status = 200) {
  return new Response(
    JSON.stringify(data),
    {
      status,
      headers: {
        "content-type":
          "application/json; charset=utf-8",
        "access-control-allow-origin":
          "*"
      }
    }
  );
}
