import { $remark } from '@milkdown/utils'
import { convertHtmlImages, parseHtmlImages, type HtmlImage, type ImageMdNode } from './imageAst'

export { convertHtmlImages, parseHtmlImages, type HtmlImage }

export const htmlImagesRemark = $remark('qj-html-images', () => () => (tree) => convertHtmlImages(tree as ImageMdNode))
