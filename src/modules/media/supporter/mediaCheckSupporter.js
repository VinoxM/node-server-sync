import { checkHeaderInside } from "#utils/preCheckUtil.js";

const MEDIA_SECRET = Object.freeze({
    MANAGEMENT: 'mAou5820.media.management',
    MANAGEMENT_INSIDE: 'mAou5820.media.management-inside',
    DISPLAY: 'mAou5820.media.display',
    DISPLAY_INSIDE: 'mAou5820.media.display-inside'
});

export function isInsideRequest(req) {
    return parseInt(req.headers['inside']) === 1;
}

export const managementSupporter = Object.freeze({
    needSecret: () => MEDIA_SECRET.MANAGEMENT,
    checkInside: (req) => checkHeaderInside(req, MEDIA_SECRET.MANAGEMENT, MEDIA_SECRET.MANAGEMENT_INSIDE)
});

export const displaySupporter = Object.freeze({
    needSecret: () => MEDIA_SECRET.DISPLAY,
    checkInside: (req) => checkHeaderInside(req, MEDIA_SECRET.DISPLAY, MEDIA_SECRET.DISPLAY_INSIDE)
});
