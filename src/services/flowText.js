// Flow 网页上各个按钮和提示的文字：简体 | 繁体 | 英文 | 韩文 | 意大利文，照 Flow 官方网页里的叫法写。
// 有固定类名的按钮优先认类名（哪种语言都一样），文字是第二道保险。
const BUTTON = {
  projectsTab: '[role="tab"][id$="-tab-projects"]',
  newProject: 'button.new-project-button',
  settings: 'button.settings-trigger-button',
  submit: 'button.generate-icon-button',
  addRef: 'button.add-menu-trigger',
  // 下载按钮的图标文字固定是 download；有的只有 aria-label
  download: ['button:has-text("download")', ...['下载', '下載', '다운로드', 'Scarica'].map((w) => `button:has-text("${w}")`),
    ...['下载', '下載', 'Download', '다운로드', 'Scarica'].map((w) => `button[aria-label*="${w}"]`)].join(', ')
};

const TEXT = {
  projects: /项目|專案|Projects|프로젝트|Progetti/i,
  newProject: /新建项目|新增專案|New project|새 프로젝트|Nuovo progetto/i,
  signIn: /Sign in|登录|登入|Get started|로그인|시작하기|^\s*Accedi\s*$/i,
  openFlow: /使用 Google Flow (创建|建立)|Create with Google Flow|在 Google Flow 中试用|Try in Google Flow|Google Flow로 만들기|Google Flow에서|Crea con Google Flow/i,
  noThanks: /不用了|No thanks|아니요|괜찮습니다|No, grazie/i,
  skipTour: /跳过|跳過|略過|关闭|關閉|完成|知道了|skip|close|dismiss|done|got it|건너뛰기|닫기|완료|salta|chiudi|fine/i,
  nextTour: /下一步|继续|繼續|next|continue|다음|계속|avanti|continua/i,
  settings: /设置触发器|設定觸發條件|Settings trigger|설정 트리거|Trigger impostazioni/i,
  image: /图片|圖片|圖像|Image|이미지|Immagin/i,
  addRef: /在提示框中添加素材|在提示詞輸入框新增素材|Add ingredient|프롬프트 상자에 소재 추가|Aggiungi riferiment/i,
  refChip: /^\s*(素材|Ingredient|소재|Riferimento)\s*$/,
  uploads: /上传的内容|上傳的?項目|Uploads|Uploaded|업로드|Caricamenti/i,
  uploadMedia: /上传媒体|上传文件|上傳媒體|上傳檔案|Upload media|Upload files|미디어 업로드|파일 업로드|Carica contenuti|Carica file/i,
  addToPrompt: /添加到提示|新增至提示詞|Add to prompt|프롬프트에 추가|Aggiungi al prompt/i,
  uploadRefused: /无法上传|無法上傳「|無法上傳這個|Failed to upload|Unable to upload|업로드할 수 없|Caricamento di .{1,200} non riuscito|Impossibile caricare questo file/i,
  submit: /开始生成|開始生成|Start generation|Create|Generate|생성 시작|Avvia generazione/i,
  close: /关闭|關閉|Close|닫기|Chiudi/i,
  generating: /正在生成|生成中|Generating|생성 중|Generazione in corso/i,
  unusual: /异常活动|異常活動|unusual activity|비정상적인 활동|attività insolita/i,
  failed: /失败|失敗|Failed|실패|无法生成|無法生成|couldn't generate|생성할 수 없|non riuscit[oa]|Impossibile generare|non è stato possibile generare/i,
  limit: /您已达到用量限额|已达到.*用量限额|已達用量上限|You(?:'ve| have) reached your (?:daily |monthly )?usage limit|out of credits|사용량 한도|한도에 도달|크레딧이 부족|Hai raggiunto il limite di utilizzo/i
};

/** 打开 Flow 时指定显示简体中文：账号本身是什么语言都行 */
function flowPageUrl(url) {
  try {
    const u = new URL(url);
    if (/^(labs\.google|flow\.google\.com)$/.test(u.hostname) && !u.searchParams.has('hl')) u.searchParams.set('hl', 'zh-CN');
    return u.href;
  } catch {
    return url;
  }
}

module.exports = { BUTTON, TEXT, flowPageUrl };
