# Torch-only replacement of pytorch3d.ops.knn.knn_points for the small point sets GVHMR uses.
from collections import namedtuple
import torch

_KNN = namedtuple("KNN", ["dists", "idx", "knn"])


def knn_points(p1, p2, lengths1=None, lengths2=None, norm=2, K=1, version=-1, return_nn=False, return_sorted=True):
    d = torch.cdist(p1, p2) ** 2  # (N, P1, P2) squared distances, as pytorch3d returns
    dists, idx = torch.topk(d, K, dim=-1, largest=False, sorted=return_sorted)
    nn = None
    if return_nn:
        nn = torch.stack([p2[b][idx[b]] for b in range(p2.shape[0])])
    return _KNN(dists=dists, idx=idx, knn=nn)
