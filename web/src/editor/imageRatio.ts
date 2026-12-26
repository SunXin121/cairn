import { $remark } from '@milkdown/utils'
import { fixImageRatios, isImageRatio, type ImageMdNode } from './imageAst'

export { fixImageRatios, isImageRatio }

export const imageRatioRemark = $remark('qj-image-ratio', () => () => (tree) => fixImageRatios(tree as ImageMdNode))
