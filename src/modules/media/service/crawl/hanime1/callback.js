export function getCanAdd() {
    const map = new Map();
    const fileRenameRegex = /[\/:"*<>?\\|]|[\p{Extended_Pictographic}\uFE0F\u200D]/gu;
    const checkRules = items => {
        if (items.length === 0) return;
        for (const elem of items) {
            const nextElem = elem.nextElementSibling;
            let author = '';
            if (nextElem && nextElem.classList.contains('subtitle')) {
                author = nextElem.querySelector('a')?.textContent || '';
            }
            author = author.split('•')[0].trim();
            author = author.replaceAll(fileRenameRegex, '');
            const href = elem.querySelector('a.video-link')?.href ?? elem.href ?? '';
            const uniqueId = /.*\?v=([0-9]+)?/.exec(href)?.[1] || '';
            if (!uniqueId) continue;
            map.set(uniqueId, { author, uniqueId });
        }
    }
    const normalItems = Array.from(document.querySelectorAll('.video-item-container a[href*="/watch?v="]'));
    checkRules(normalItems);
    const insideItems = Array.from(document.querySelectorAll(".home-rows-videos-wrapper a[href*='/watch?v='], #related-tabcontent a[href*='/watch?v=']"));
    checkRules(insideItems);
    return Array.from(map.values());
}

export function getInfo(skipInside = false, skipDance = false, current = false) {
    const result = { urlList: [], author: null, playlist: null };
    let urls = [];
    // 判断里
    const artist = document.querySelector("#video-artist-name");
    const animeType = String(artist?.attributes.getNamedItem("href")?.value) || '';
    const isInside = ['裏番', '泡麵番'].some(o => animeType.endsWith(o));
    if (isInside && skipInside) return result;
    // 获取作者
    const fileRenameRegex = /[\/:"*<>?\\|]|[\p{Extended_Pictographic}\uFE0F\u200D]/gu;
    let author = ("" + artist?.textContent || 'unknown').replaceAll(/\\/g, '').replace(fileRenameRegex, '').trim()
    // 去除圆括号及其中的内容（如作者名后的补充说明）
    let authorTrim = author.replace(/\(.*?\)/g, "").trim()
    let authorDeform = author.replace(/_/g, " ").trim()
    const replaceStr = (title, authorStr) => {
        let str = String(title)
        let findStr = '[' + authorStr.toLowerCase() + ']'
        const index = str.toLowerCase().indexOf(findStr)
        if (index === 0) return str.substring(findStr.length).trim()
        return title
    }
    const titleHandler = title => {
        let str = String(title).replaceAll(fileRenameRegex, '');
        str = replaceStr(str, author);
        str = replaceStr(str, authorTrim);
        str = replaceStr(str, authorDeform);
        return str.replace('[中文字幕]', '').trim();
    }
    const urlSeen = new Set();
    const urlMatches = [
        ({ title }) => title.indexOf("新番預告") === -1,  // 去除新番预告
        ({ title }) => skipDance ? ("" + title).toLowerCase().indexOf("dance") === -1 : true // 去除跳舞
    ]
    Array.from(document.querySelectorAll(current ? "#playlist-scroll>div.videos-scroll" : "#playlist-scroll>div")).reverse().forEach(div => {
        // 取出播放列表各项的链接、标题
        const href = div.querySelector("div.thumb-container>a")?.attributes.getNamedItem("href").value || ''
        const id = /.*\?v=([0-9]+)?/.exec(href)?.[1] || ''
        const title = titleHandler(div.querySelector("h4.video-title>a")?.textContent || '')
        if (href && !urlSeen.has(href) && urlMatches.every(f => f({ href, title }))) {
            urlSeen.add(href);
            urls.push({ href, title, id })
        }
    })
    if (urls.length > 0 && isInside) {
        // 如果是里,去除候补项
        urls = urls.filter(o => !o.title.startsWith('[中字後補]') && !o.title.startsWith('[中文後補]'))
        // 修改保存文件名为里名
        result.playlist = (document.querySelector("#playlist-top-block h4 a")?.textContent.replace(fileRenameRegex, '') || urls[0].title.replace(/[0-9]*$/, '')).trim()
    }
    result.urlList = urls;
    result.author = author;
    return result
}

export async function getDownload() {
    const qualityRegex = /(?:^|[^0-9])(4320|2160|1440|1080|720|540|480|360)p?(?:[^0-9]|$)/;
    const qualityAliasRules = [
        [/(?:^|[^a-z0-9])(8k|uhd)(?:[^a-z0-9]|$)/, 4320],
        [/(?:^|[^a-z0-9])(4k|2k)(?:[^a-z0-9]|$)/, 2160],
        [/(?:^|[^a-z0-9])(fhd|fullhd|1080)(?:[^a-z0-9]|$)/, 1080],
        [/(?:^|[^a-z0-9])(hd|720)(?:[^a-z0-9]|$)/, 720],
        [/(?:^|[^a-z0-9])(sd|480)(?:[^a-z0-9]|$)/, 480]
    ];
    function getQualityScore(href = "") {
        const text = href.toLowerCase();
        const resMatch = text.match(qualityRegex);
        if (resMatch) {
            return Number(resMatch[1]);
        }
        for (const [regex, score] of qualityAliasRules) {
            if (regex.test(text)) return score;
        }
        return 0;
    }
    function pickHighestQualityLink(table) {
        const links = Array.from(table.querySelectorAll("a.exoclick-popunder"));
        if (links.length === 0) return null;
        let bestLink = null;
        let bestScore = -1;
        for (const link of links) {
            const score = getQualityScore(link.href || link.getAttribute("data-url") || '');
            if (score > bestScore) {
                bestScore = score;
                bestLink = link;
            }
        }
        return bestScore > 0 ? bestLink : links[0];
    }
    let result = null
    const title = document.querySelector("h3")?.textContent || '';
    const uploadDate = (document.querySelector(".mobile-padding p")?.textContent || '').match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
    let uploadTime = null
    if (uploadDate) {
        const [year, month, day] = uploadDate.split('-').map(Number);
        const now = new Date();
        uploadTime = new Date(
            year,
            month - 1,
            day,
            now.getHours(),
            now.getMinutes(),
            now.getSeconds(),
            now.getMilliseconds()
        ).toString();
    }
    const firstLinksPerTable = Array.from(document.querySelectorAll("table.download-table"))
        .map(pickHighestQualityLink)
        .filter(Boolean);
    if (firstLinksPerTable.length > 0) {
        const img = document.querySelector("img.download-image")
        result = {
            title: title || firstLinksPerTable[0].download || '',
            href: firstLinksPerTable.map(elem => ({ url: elem.href || elem.getAttribute("data-url") || '', title: elem.download || '' })).filter(Boolean),
            cover: img?.src ?? '',
            uploadTime
        }
    }
    return result
}

export async function getTags() {
    return Array.from(document.querySelectorAll(".video-details-wrapper>div.single-video-tag>a[href^='/search']")).map(item => (Array.from(item.childNodes).find(n => n.nodeType === 3)?.nodeValue || item.innerText).trim());
}